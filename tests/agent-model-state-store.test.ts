import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AgentModelStateStore } from "../src/core/agent-model-state-store.ts";
import type { AgentModelStateSnapshot } from "../src/shared/types.ts";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "orbit-test-model-state-"));
}

function snapshot(overrides: Partial<AgentModelStateSnapshot> = {}): AgentModelStateSnapshot {
  return {
    agentId: "developer",
    runtimeKind: "claude-code",
    configId: "model",
    choices: [
      { value: "model-a", name: "模型 A" },
      { value: "model-b", name: "模型 B" },
    ],
    currentValue: "model-a",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("update writes per-agent snapshots and load reads them back", () => {
  const dir = tempDir();
  try {
    const store = new AgentModelStateStore(dir);
    store.update("ws1", snapshot());
    store.update("ws1", snapshot({ agentId: "reviewer", runtimeKind: "codex", currentValue: "model-b" }));

    assert.equal(store.get("ws1", "developer")?.currentValue, "model-a");
    assert.equal(store.get("ws1", "reviewer")?.runtimeKind, "codex");
    assert.equal(store.get("ws1", "missing"), undefined);
    assert.deepEqual(store.load("ws2"), {}, "工作区之间相互独立");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("updating the same agent replaces its snapshot without touching others", () => {
  const dir = tempDir();
  try {
    const store = new AgentModelStateStore(dir);
    store.update("ws1", snapshot());
    store.update("ws1", snapshot({ currentValue: "model-b", updatedAt: "2026-02-01T00:00:00.000Z" }));

    const states = store.load("ws1");
    assert.equal(Object.keys(states).length, 1);
    assert.equal(states.developer?.currentValue, "model-b");
    assert.equal(states.developer?.updatedAt, "2026-02-01T00:00:00.000Z");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshots with a reasoning section round-trip through the store", () => {
  const dir = tempDir();
  try {
    const store = new AgentModelStateStore(dir);
    store.update("ws1", snapshot({
      runtimeKind: "codebuddy",
      reasoning: {
        configId: "thought_level",
        choices: [
          { value: "enabled", name: "Enabled" },
          { value: "high", name: "High" },
        ],
        currentValue: "high",
        currentValueSource: "session",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    }));
    const loaded = store.get("ws1", "developer");
    assert.equal(loaded?.reasoning?.configId, "thought_level");
    assert.equal(loaded?.reasoning?.currentValue, "high");
    assert.deepEqual(loaded?.reasoning?.choices.map((choice) => choice.value), ["enabled", "high"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshots with a malformed reasoning section are rejected", () => {
  const dir = tempDir();
  try {
    const store = new AgentModelStateStore(dir);
    const malformed = snapshot({
      reasoning: { configId: 42 } as unknown as AgentModelStateSnapshot["reasoning"],
    });
    assert.throws(() => store.update("ws1", malformed), /ORBIT_DATA/);
    assert.equal(store.get("ws1", "developer"), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("only missing files return an empty state", () => {
  const dir = tempDir();
  try {
    const store = new AgentModelStateStore(dir);
    assert.deepEqual(store.load("missing"), {});

    const filePath = path.join(dir, "workspaces", "ws1", "agent-model-state.json");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "{}");
    assert.throws(() => store.update("ws1", snapshot()), /ORBIT_DATA/);
    assert.equal(fs.readFileSync(filePath, "utf8"), "{}");
    fs.writeFileSync(filePath, "not json");
    assert.throws(() => store.load("ws1"), /ORBIT_DATA/);

    fs.writeFileSync(filePath, JSON.stringify({ states: { developer: "corrupt" } }));
    assert.throws(() => store.get("ws1", "developer"), /ORBIT_DATA/);

    fs.writeFileSync(filePath, JSON.stringify({ states: { developer: {} } }));
    assert.throws(() => store.get("ws1", "developer"), /ORBIT_DATA/);

    fs.writeFileSync(filePath, JSON.stringify({
      states: {
        developer: { ...snapshot(), agentId: "other-agent" },
      },
    }));
    assert.throws(() => store.get("ws1", "developer"), /ORBIT_DATA/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshots persist on disk under the workspace directory", () => {
  const dir = tempDir();
  try {
    const store = new AgentModelStateStore(dir);
    store.update("ws1", snapshot());
    const raw = JSON.parse(
      fs.readFileSync(path.join(dir, "workspaces", "ws1", "agent-model-state.json"), "utf8"),
    ) as { states: Record<string, AgentModelStateSnapshot> };
    assert.equal(raw.states.developer?.configId, "model");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("filter cached model choices without rewriting other seats or their observed values", () => {
  const root = tempDir();
  try {
    const store = new AgentModelStateStore(root);
    const old = "gpt-6-astra[high]";
    const state = snapshot({ runtimeKind: "codex", currentValue: old,
      choices: [old, "gpt-6.3-astra[high]"].map(value => ({value, name: value})) });
    store.update("ws1", state);
    const visible = store.get("ws1", state.agentId);
    assert.equal(visible?.currentValue, old);
    assert.deepEqual(visible?.choices, state.choices.slice(1));
    store.update("ws1", snapshot({agentId: "other"}));
    const file = path.join(root,"workspaces","ws1","agent-model-state.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(file,"utf8")).states.developer, state);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
