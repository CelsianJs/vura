// Node 20.0–20.5 emit this startup warning when Vura adds its loader flag.
// Keep project warnings and user-supplied warning options intact.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning: string | Error, ...args: unknown[]) {
  if (warning === 'Custom ESM Loaders is an experimental feature and might change at any time' && args[0] === 'ExperimentalWarning') {
    process.emitWarning = emitWarning;
    return;
  }
  Reflect.apply(emitWarning, process, [warning, ...args]);
};
