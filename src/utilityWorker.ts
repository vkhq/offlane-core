// A worker that can be stopped at any moment. Electron does nothing when
// asked to stop a utility process that hasn't started yet, so one let go of
// straight after it was made (a job cancelled at once) would be left
// running. Here it is stopped as soon as it has started instead.
//
// No Electron import: the process is passed in, and tests a fake.

/** What is used of Electron's UtilityProcess. */
type Spawned = {
  kill: () => boolean;
  once: (event: 'spawn', listener: () => void) => unknown;
};

/** `child`, whose `kill` works from the moment it was made. */
export function stoppable<T extends Spawned>(child: T): T {
  const kill = child.kill.bind(child);
  let stopped = false;
  child.once('spawn', () => {
    if (stopped) kill();
  });
  child.kill = () => {
    stopped = true;
    return kill();
  };
  return child;
}
