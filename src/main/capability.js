// What a connector can do right now, in three steps the person can tell apart: configured (it is set up), effective (nothing in the
// settings or credentials stops it) and callable (it is running and at least one tool would actually be sent to the model).
// Pure: list() feeds it facts and the window shows the answer, so the badge and the tools the model gets cannot disagree.
function capability({ disabled, status, error, auth, missingSecrets = [], tools = [] }) {
  const total = tools.length, usable = tools.filter((t) => t.enabled !== false).length;
  let reason = '';
  if (disabled) reason = 'Disconnected';
  else if (missingSecrets.length) reason = `Missing credential${missingSecrets.length > 1 ? 's' : ''}: ${missingSecrets.join(', ')}`;
  else if (auth?.state === 'required') reason = 'Sign-in needed';
  const effective = !reason;
  if (effective && status !== 'running') reason = status === 'error' ? `Not running: ${String(error || 'error').slice(0, 120)}` : status === 'starting' ? 'Starting' : 'Not started';
  else if (effective && !usable) reason = total ? 'Every tool is turned off' : 'The connector offers no tools';
  const callable = effective && status === 'running' && usable > 0;
  return { configured: true, effective, callable, tools: { total, usable }, reason };
}
module.exports = { capability };
