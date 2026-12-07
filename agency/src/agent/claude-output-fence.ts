type TextContent = { type?: unknown; content?: { type?: unknown; text?: unknown } }
type ResultFields = { content?: TextContent[] }
type ResultFacts = { command?: { output?: unknown } }
type FieldsOfResult = (this: unknown, toolUse: unknown, result: unknown, facts: ResultFacts) => ResultFields
export type ToolCallRenderer = { prototype: { fieldsOfResult?: unknown } }

export function fenceCommandOutput(output: string): string {
  let longest = 0
  for (const match of output.matchAll(/^ {0,3}(`{3,})/gm)) longest = Math.max(longest, match[1]!.length)
  const fence = "`".repeat(Math.max(3, longest + 1))
  return fence + "console\n" + output + "\n" + fence
}

export function patchCommandOutputFence(renderer: ToolCallRenderer): void {
  const original = renderer.prototype.fieldsOfResult
  if (typeof original !== "function") throw new Error("claude-agent-acp: AcpToolCallRenderer.prototype.fieldsOfResult is missing, so command output cannot be fenced")
  const fieldsOfResult = original as FieldsOfResult
  renderer.prototype.fieldsOfResult = function (this: unknown, toolUse: unknown, result: unknown, facts: ResultFacts): ResultFields {
    const fields = fieldsOfResult.call(this, toolUse, result, facts)
    const output = facts?.command?.output, item = fields?.content?.length === 1 ? fields.content[0] : undefined
    if (typeof output !== "string" || item?.type !== "content" || item.content?.type !== "text") return fields
    const trimmed = output.trimEnd()
    if (item.content.text !== "```console\n" + trimmed + "\n```") return fields
    return { ...fields, content: [{ ...item, content: { ...item.content, text: fenceCommandOutput(trimmed) } }] }
  }
}