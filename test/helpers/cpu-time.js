"use strict";
/**
 * CPU time used by this process, for "this must not blow up" bounds on in-process
 * work. A wall-clock bound also measures whatever else the machine is doing; CPU
 * time (user + system, all threads, so threadpool work counts too) does not
 * include time spent waiting for a core. It excludes idle waiting as well: do not
 * use it to assert a timer or deadline, and give async tests a `timeout` for hangs.
 */
function startCpuClock() {
  const start = process.cpuUsage();
  return () => {
    const used = process.cpuUsage(start);
    return (used.user + used.system) / 1000; // milliseconds
  };
}

module.exports = { startCpuClock };
