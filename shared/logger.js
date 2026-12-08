/** Structured JSON logs: one line per event, always tagged with service (and requestId when known). */
function log(service, level, msg, extra = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, service, msg, ...extra });
  if (level === 'error') console.error(line);
  else console.log(line);
}

module.exports = { log };
