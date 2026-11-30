import { trace } from "./trace";

// =============================================================================
// One plugin instance per directory per process
// =============================================================================
//
// OpenCode 2 can set a plugin up again without tearing the previous setup down.
// Measured 2026-11-30: one process held two managers for the same directory, with
// two status servers (ports 5165 and 5167) and the same background task in both.
// Each manager keeps its own event subscription, its own memory of which turns
// were already announced, and its own polling loop, so one finished turn was
// announced once by each of them — the parent received the same notice two or
// three times, minutes apart, depending on how many instances had loaded the task.
//
// The registry lives on `globalThis`, not in the module, because the failure it
// guards against is the module being evaluated again: a module-level variable is
// reset by exactly the event that creates the second instance. A symbol key keeps
// two copies of the bundle from disagreeing about where the registry lives.

const REGISTRY_KEY = Symbol.for("better-opencode-async-agents.instances");

type Teardown = () => void;

type Registry = Map<string, Teardown>;

function registry(): Registry {
  const holder = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Registry };
  if (!holder[REGISTRY_KEY]) holder[REGISTRY_KEY] = new Map<string, Teardown>();
  return holder[REGISTRY_KEY];
}

/**
 * Registers this instance as the owner of a directory, tearing down whatever
 * instance claimed that directory before it.
 *
 * The previous teardown runs before the new instance is registered, so a failure
 * inside it cannot leave the directory claimed by nobody: it is caught, recorded
 * in the trace, and the new instance takes over regardless.
 *
 * @returns a release function, idempotent, which tears the instance down and
 *   gives up the directory only if this instance is still the owner — a released
 *   instance must never delete the entry of the instance that replaced it.
 */
export function claimInstance(directory: string, teardown: Teardown): Teardown {
  const instances = registry();
  const previous = instances.get(directory);

  if (previous) {
    // This is the case that produced duplicate notices: a live manager from an
    // earlier setup, still subscribing and still announcing.
    trace("plugin.superseded", { directory, instances: instances.size + 1 });
    console.log(
      `[bgagent] a previous instance for ${directory} was still running; stopping it before taking over`
    );
    try {
      previous();
    } catch (error) {
      trace("plugin.supersede.error", {
        directory,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let released = false;
  const release: Teardown = () => {
    if (released) return;
    released = true;
    teardown();
    // Only the current owner may remove the entry: after a takeover, the old
    // instance's release is a no-op for the registry.
    if (instances.get(directory) === release) instances.delete(directory);
  };

  instances.set(directory, release);
  return release;
}

/** Test seam: forget every claimed directory. */
export function resetInstances(): void {
  registry().clear();
}

/** Test seam: how many directories this process believes it owns. */
export function claimedDirectories(): string[] {
  return [...registry().keys()];
}
