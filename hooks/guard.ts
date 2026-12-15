/**
 * The voice safety guard's judgement: what a tool call would do that cannot
 * be taken back, if anything. Speech recognition mishears, so in a turn that
 * began with a spoken request such a call is put to the person first.
 *
 * It reads the command as text and errs towards asking: a harmless command
 * that only mentions one of these costs a click, a missed one costs data.
 */

const SHELL_RISKS: readonly (readonly [RegExp, string])[] = [
  [/\b(rm|rmdir|unlink|shred|del|erase|rd|remove-item|clear-content|clear-recyclebin)\b|\s-delete\b/i, 'deletes files'],
  [
    /\bgit\b[^|;&]*\b(push|clean|restore|reset\s+--hard|checkout\s+(--|\.)|branch\s+-D|stash\s+(drop|clear))/i,
    'publishes or throws away git work',
  ],
  [
    /\b(drop\s+(table|database|schema|index|collection)|truncate\s+table|delete\s+from)\b|\.(drop|dropDatabase|deleteMany|deleteOne)\(/i,
    'deletes data',
  ],
  [
    /\b(az|aws|gcloud|kubectl|helm|terraform|docker|podman|gh|npm|pnpm|yarn)\b[^|;&]*\b(delete|destroy|rm|rmi|prune|purge|remove|publish|unpublish|merge)\b/i,
    'deletes or publishes something outside this folder',
  ],
  [/\b(mkfs|diskpart|format-volume|clear-disk|remove-partition)\b|\breg\s+delete\b|\bdd\b[^|;&]*\bof=/i, 'wipes a disk or the registry'],
  [/\b(shutdown|reboot|poweroff|stop-computer|restart-computer)\b/i, 'shuts this machine down'],
]

const CONNECTOR_RISK = /^(delete|remove|trash|drop|destroy|purge|wipe|erase|truncate|send|forward|reply|publish|merge)$/

/** The words of a tool's own name: `mcp__gmail__send_message` gives send, message. */
const nameWords = (tool: string): string[] =>
  (tool.split('__').pop() ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)

/**
 * What the call would do that cannot be undone, as a phrase that follows
 * "this call", or undefined for a call the guard lets be.
 */
export function riskOf(tool: string, input: unknown): string | undefined {
  if (tool === 'Bash' || tool === 'PowerShell') {
    const command = (input as { command?: unknown } | null)?.command
    if (typeof command !== 'string') return undefined
    return SHELL_RISKS.find(([pattern]) => pattern.test(command))?.[1]
  }
  if (tool.startsWith('mcp__') && nameWords(tool).some(word => CONNECTOR_RISK.test(word))) {
    return 'deletes or sends something through a connector'
  }
  return undefined
}
