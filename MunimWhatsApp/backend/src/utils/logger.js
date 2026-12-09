const levels = { debug: 10, info: 20, warn: 30, error: 40 };
const configuredLevel = process.env.LOG_LEVEL || 'info';

export function log(level, message, metadata = {}) {
  if ((levels[level] ?? 20) < (levels[configuredLevel] ?? 20)) return;
  const entry = { time: new Date().toISOString(), level, message, ...metadata };
  const output = JSON.stringify(entry);
  if (level === 'error') console.error(output);
  else if (level === 'warn') console.warn(output);
  else console.log(output);
}
