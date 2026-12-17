// Offline ACP peer. Synthetic values exercise plumbing, not account access.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const reply = (id, result) => send({ id, result });
const sessionId = "test-session";
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
const select = (id, ...values) => ({
  id, category: id, type: "select", name: id, currentValue: values[0],
  options: values.map((value) => ({ name: value, value })),
});
const configOptions = [
  select("model", "gemini-4-carbon", "gemini-4-neon", "gemini-3.1-pro"),
  select("mode", "default", "plan", "auto"),
  select("thought_level", "medium", "high"),
];
let promptId;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  appendFileSync("trace", (method ?? result?.outcome?.optionId) + "\n");
  if (method === "initialize") {
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
  } else if (method === "session/new" || method === "session/resume") {
    if (process.env.TEST_AUTH === "missing") send({ id, error: { code: -32000, message: "Authentication required" } });
    else if (params.sessionId && params.sessionId !== sessionId) throw new Error("Unexpected session");
    else reply(id, { sessionId, configOptions });
  } else if (method === "session/set_config_option") {
    const option = configOptions.find((item) => item.id === params.configId);
    if (!option.options.some(({ value }) => value === params.value)) throw new Error("Unknown choice");
    option.currentValue = params.value;
    reply(id, { configOptions });
  } else if (method === "session/prompt") {
    if (process.env.TEST_CHALLENGE === "1") {
      const text = params.prompt[0].text.split(" ").at(-1);
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      reply(id, { stopReason: "end_turn" });
      continue;
    }
    promptId = id;
    const toolCall = { toolCallId: "read", kind: "read", title: "Read", status: "pending" };
    update({ sessionUpdate: "tool_call", ...toolCall });
    if (process.env.TEST_WAIT !== "1") {
      send({ id: 700, method: "session/request_permission", params: { sessionId, toolCall, options: [
        { kind: "allow_once", optionId: "allow", name: "Allow" },
        { kind: "reject_once", optionId: "deny", name: "Deny" },
      ] } });
    }
  } else if (method === "session/cancel" || result?.outcome?.optionId === "deny") {
    reply(promptId, { stopReason: "cancelled" });
  } else if (id === 700 && result?.outcome?.optionId === "allow") {
    update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: "sample" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture-ok" } });
    reply(promptId, { stopReason: "end_turn" });
  }
}
