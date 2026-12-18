/// <reference types="mocha" />

import { Test } from "mocha";
import type {
  ActionStatus,
  EffectTriggerCombo,
  SlotMigrateEffect,
  TopologyChangeStandaloneEffect,
} from "./fault-injector";
import { FaultInjectorClient } from "./fault-injector";
import type { RedisConnectionConfig } from "./test.util";

/** How the runner discovers and starts one family of fault injector effects. */
export interface EffectFamily<TEffect extends string> {
  listTriggerCombos(
    faultInjector: FaultInjectorClient,
    effect: TEffect
  ): Promise<EffectTriggerCombo<TEffect>[]>;
  start(
    faultInjector: FaultInjectorClient,
    params: { bdbId: number; effect: TEffect; trigger: string }
  ): Promise<{ action_id: string }>;
}

/** Standalone topology changes (MIGRATING, MOVING, FAILING_OVER, ...). */
export const STANDALONE_TOPOLOGY_CHANGE: EffectFamily<TopologyChangeStandaloneEffect> =
  {
    listTriggerCombos: (faultInjector, effect) =>
      faultInjector.listTopologyChangeStandaloneTriggerCombos(effect),
    start: (faultInjector, params) =>
      faultInjector.topologyChangeStandaloneAction(params),
  };

/** OSS cluster API slot migrations (SMIGRATING, SMIGRATED). */
export const SLOT_MIGRATION: EffectFamily<SlotMigrateEffect> = {
  listTriggerCombos: (faultInjector, effect) =>
    faultInjector.listSlotMigrateTriggerCombos(effect),
  start: (faultInjector, params) => faultInjector.slotMigrateAction(params),
};

export interface EffectTriggerContext<
  TEffect extends string = TopologyChangeStandaloneEffect
> {
  effect: TEffect;
  trigger: string;
  /** Connection details of the database created for this trigger. */
  databaseConfig: RedisConnectionConfig;
  /** Starts the topology change and returns a handle for its completion. */
  startEffect: () => Promise<RunningEffect>;
}

export interface RunningEffect {
  /** Waits for the runner-owned action completion task. */
  waitForCompletion(): Promise<ActionStatus>;
}

const EFFECT_TIMEOUT_MS = 240_000;

/**
 * Drives the fault injector lifecycle for one family of effects: trigger
 * discovery, database creation, effect execution and cleanup. Test bodies
 * receive a context with the created database and the effect controls, and
 * keep their assertions inline.
 */
export class EffectRunner<TEffect extends string> {
  private readonly combosByEffect = new Map<
    TEffect,
    EffectTriggerCombo<TEffect>[]
  >();

  /**
   * With `resetCluster`, every test first deletes all databases on the
   * cluster and takes its nodes out of maintenance mode, as the node-redis
   * scenarios do, so an earlier failed effect cannot affect it.
   */
  constructor(
    private readonly faultInjector: FaultInjectorClient,
    private readonly family: EffectFamily<TEffect>,
    private readonly options: { resetCluster?: boolean } = {}
  ) {}

  /**
   * Defines a mocha suite for an effect, titled `<title> [<effect>]`, with
   * one test per discovered trigger combination, titled
   * `<trigger>, <database config>`. Each test gets a dedicated database that
   * is deleted after the effect has settled. An optional trigger selects all
   * configurations for that trigger.
   *
   * Discovery is asynchronous, so the tests are added from a `before` hook.
   * Mocha skips the hooks of a suite without a matching test, so filter
   * runs with `--grep` on the effect or the title, not on a trigger.
   */
  it(
    title: string,
    effect: TEffect,
    run: (context: EffectTriggerContext<TEffect>) => Promise<void>,
    options: { trigger?: string } = {}
  ): void {
    const triggerLabel = options.trigger ? `, ${options.trigger}` : "";
    let combos: EffectTriggerCombo<TEffect>[] = [];

    const suite = describe(`${title} [${effect}${triggerLabel}]`, () => {
      before(async () => {
        combos = await this.discoverTriggers(effect, options.trigger);
        for (const combo of combos) {
          suite.addTest(
            new Test(`${combo.trigger}, ${combo.databaseConfig.name}`, () =>
              this.runCombo(effect, combo, run)
            )
          );
        }
      });

      it("discovers trigger combinations", () => {
        if (combos.length === 0) {
          throw new Error(
            `No triggers discovered for effect: ${effect}${triggerLabel}`
          );
        }
      });
    });
  }

  private async runCombo(
    effect: TEffect,
    combo: EffectTriggerCombo<TEffect>,
    run: (context: EffectTriggerContext<TEffect>) => Promise<void>
  ): Promise<void> {
    if (this.options.resetCluster) {
      await this.faultInjector.resetCluster();
    }
    const databaseConfig = await this.faultInjector.createDatabase(
      combo.databaseConfig
    );
    console.log(
      `    effect=${effect} trigger=${combo.trigger} bdb=${databaseConfig.bdbId}`
    );

    await this.runTrigger(effect, combo, databaseConfig, run);
  }

  private async runTrigger(
    effect: TEffect,
    combo: EffectTriggerCombo<TEffect>,
    databaseConfig: RedisConnectionConfig,
    run: (context: EffectTriggerContext<TEffect>) => Promise<void>
  ): Promise<void> {
    const errors: unknown[] = [];
    let effectStarted = false;
    let runningEffectTask: Promise<RunningEffect> | undefined;

    const retainError = (error: unknown) => {
      if (!errors.includes(error)) {
        errors.push(error);
      }
    };

    try {
      try {
        await run({
          effect,
          trigger: combo.trigger,
          databaseConfig,
          startEffect: () => {
            if (effectStarted) {
              throw new Error("The effect has already been started");
            }
            effectStarted = true;

            runningEffectTask = Promise.resolve()
              .then(() =>
                this.family.start(this.faultInjector, {
                  bdbId: databaseConfig.bdbId,
                  effect,
                  trigger: combo.trigger,
                })
              )
              .then(({ action_id: actionId }) => {
                const completion = this.faultInjector.waitForAction(actionId, {
                  maxWaitTimeMs: EFFECT_TIMEOUT_MS,
                });
                void completion.catch(() => {});

                return {
                  waitForCompletion: () => completion,
                };
              });
            // The runner observes this task after the body exits. Attach a
            // handler now as well in case the body starts it without awaiting.
            void runningEffectTask.catch(() => {});

            return runningEffectTask;
          },
        });
      } catch (error) {
        retainError(error);
      }

      if (runningEffectTask) {
        try {
          const runningEffect = await runningEffectTask;
          await runningEffect.waitForCompletion();
        } catch (error) {
          retainError(error);
        }
      }
    } finally {
      try {
        await this.faultInjector.deleteDatabaseWithRetry(databaseConfig.bdbId);
      } catch (error) {
        retainError(error);
      }
    }

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      // Mocha prints only the message, not the aggregated errors.
      const messages = errors.map((error) =>
        error instanceof Error ? error.message : String(error)
      );
      throw new AggregateError(
        errors,
        `Multiple failures while running effect ${effect} with trigger ${
          combo.trigger
        }:\n${messages.map((message) => `- ${message}`).join("\n")}`
      );
    }
  }

  private async discoverTriggers(
    effect: TEffect,
    trigger?: string
  ): Promise<EffectTriggerCombo<TEffect>[]> {
    let combos = this.combosByEffect.get(effect);
    if (!combos) {
      combos = await this.family.listTriggerCombos(this.faultInjector, effect);
      this.combosByEffect.set(effect, combos);
    }

    return trigger
      ? combos.filter((combo) => combo.trigger === trigger)
      : combos;
  }
}
