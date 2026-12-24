// Regression test for the plugin lifecycle across multiple instances.
//
// Bug (global install): the plugin can load in more than one location per
// server process. The RPC namespace was registered by the first instance
// only, and every instance's dispose checked the SHARED rt.owner flag - so
// closing a second workspace tore down the first owner's RPC registration
// ("RPC is unavailable: live-review"). The same race killed RPC on hot
// reloads when the new instance loads before the old one is disposed.
//
// Scenario required by the bug report:
// open A and B -> close B -> listSessions in A still works -> close A ->
// resources released exactly once.
import { test } from "node:test"
import assert from "node:assert/strict"

const GLOBAL_KEY = "__opencodeLiveReview"

interface Counters {
  registers: number
  regDisposes: number
  hookDisposes: number
  subscribes: number
  storageSets: number
  watcherCloses: number
}

function makeCounters(): Counters {
  return {
    registers: 0,
    regDisposes: 0,
    hookDisposes: 0,
    subscribes: 0,
    storageSets: 0,
    watcherCloses: 0,
  }
}

interface FakeReg {
  disposed: boolean
}

function makeCtx(
  dir: string,
  counters: Counters,
  state: { impls?: Record<string, (input: unknown) => Promise<unknown>>; regs: FakeReg[] },
) {
  const ctx: Record<string, unknown> = {
    app: { version: "2.6.6-test" },
    location: { directory: dir },
    session: { list: async () => ({ data: [] }) },
    storage: {
      get: async () => undefined,
      set: async () => {
        counters.storageSets++
      },
      remove: async () => {},
    },
    event: {
      subscribe: async function* () {
        counters.subscribes++
        // Yield nothing: the subscription loop simply ends.
      },
    },
    tool: {
      hook: async () => {
        return {
          dispose: async () => {
            counters.hookDisposes++
          },
        }
      },
    },
    rpc: {
      register: async (_ns: unknown, impls: Record<string, (input: unknown) => Promise<unknown>>) => {
        counters.registers++
        state.impls = impls
        const reg: FakeReg = { disposed: false }
        state.regs.push(reg)
        return {
          events: { emit: async () => {} },
          dispose: async () => {
            reg.disposed = true
            counters.regDisposes++
          },
        }
      },
    },
  }
  return ctx
}

function runtime(): Record<string, unknown> | undefined {
  return (globalThis as Record<string, unknown>)[GLOBAL_KEY] as Record<string, unknown> | undefined
}

test("closing a second instance must not destroy the first owner's RPC", async () => {
  delete (globalThis as Record<string, unknown>)[GLOBAL_KEY]
  const plugin = (await import("../src/server/index.ts")).default as {
    setup: (ctx: unknown) => Promise<() => Promise<void>>
  }

  // Open A (first instance -> owner).
  const cA = makeCounters()
  const state: { impls?: Record<string, (input: unknown) => Promise<unknown>>; regs: FakeReg[] } = {
    regs: [],
  }
  const disposeA = await plugin.setup(makeCtx("dirA", cA, state))
  assert.equal(cA.registers, 1, "A registers the RPC namespace")
  const regA = state.regs[0]

  // Open B (second instance, different location).
  const cB = makeCounters()
  const disposeB = await plugin.setup(makeCtx("dirB", cB, state))
  assert.equal(cB.registers, 1, "B registers its own RPC entry (core keeps a stack)")

  // Close B: it must NOT touch A's shared resources.
  await disposeB()
  assert.equal(regA.disposed, false, "A's RPC registration survives closing B")
  assert.equal(cB.regDisposes, 1, "B only disposes its own registration")
  assert.ok(state.impls, "RPC impls still present")
  // listSessions in A works after B is gone.
  const out = (await state.impls!.listSessions!({})) as { sessions?: unknown[] }
  assert.ok(Array.isArray(out.sessions), "listSessions in A returns sessions after B closed")

  // Close A (owner): shared resources released exactly once.
  const rtBefore = runtime()
  assert.ok(rtBefore, "runtime exists while A is open")
  // Count watcher closes on the live runtime instance.
  const watcher = rtBefore.watcher as { closeAll: () => void } | null
  if (watcher) {
    const orig = watcher.closeAll.bind(watcher)
    watcher.closeAll = () => {
      cA.watcherCloses++
      orig()
    }
  }
  await disposeA()
  assert.equal(cA.regDisposes, 1, "A's registration disposed exactly once")
  assert.equal(cA.hookDisposes, 1, "A's tool hook disposed exactly once")
  assert.equal(cA.watcherCloses, 1, "watcher closed exactly once on owner teardown")
  assert.ok(cA.storageSets > 0, "owner teardown saves state to storage once")
  const rtAfter = runtime()
  assert.ok(rtAfter, "runtime object kept for a future instance")
  assert.equal(rtAfter.owner, false, "owner flag released after the last instance closes")

  delete (globalThis as Record<string, unknown>)[GLOBAL_KEY]
})

test("hot-reload order (new instance loads before old is disposed) keeps RPC alive", async () => {
  delete (globalThis as Record<string, unknown>)[GLOBAL_KEY]
  const plugin = (await import("../src/server/index.ts")).default as {
    setup: (ctx: unknown) => Promise<() => Promise<void>>
  }

  // Old instance (owner).
  const cOld = makeCounters()
  const state: { impls?: Record<string, (input: unknown) => Promise<unknown>>; regs: FakeReg[] } = {
    regs: [],
  }
  const disposeOld = await plugin.setup(makeCtx("dirA", cOld, state))
  const regOld = state.regs[0]

  // Reload: the NEW instance loads first (same code version -> adopts the
  // existing runtime), the old one is disposed afterwards.
  const cNew = makeCounters()
  const disposeNew = await plugin.setup(makeCtx("dirA", cNew, state))

  await disposeOld()
  assert.equal(regOld.disposed, true, "old instance disposes its own registration")
  // The new instance's registration must remain usable.
  const regNew = state.regs[state.regs.length - 1]
  assert.equal(regNew.disposed, false, "new instance's RPC stays available after reload")
  const out = (await state.impls!.listSessions!({})) as { sessions?: unknown[] }
  assert.ok(Array.isArray(out.sessions), "listSessions works after reload")
  // The survivor must have taken over collection (event subscription).
  const rt = runtime()
  assert.ok(rt, "runtime alive after reload")
  assert.equal(rt.owner, true, "survivor instance took over as owner")
  assert.ok(cNew.subscribes >= 1, "survivor subscribes to events after taking over")

  await disposeNew()
  delete (globalThis as Record<string, unknown>)[GLOBAL_KEY]
})

test("a runtime with a stale shape is recreated instead of crashing setup", async () => {
  delete (globalThis as Record<string, unknown>)[GLOBAL_KEY]
  const plugin = (await import("../src/server/index.ts")).default as {
    setup: (ctx: unknown) => Promise<() => Promise<void>>
  }

  // Create a real runtime, then strip the fields the lifecycle fix relies
  // on (as an intermediate hot-reload build could leave behind) while
  // keeping the same code version so the version check alone would not
  // notice the stale shape.
  const c0 = makeCounters()
  const state0: { impls?: Record<string, (input: unknown) => Promise<unknown>>; regs: FakeReg[] } = {
    regs: [],
  }
  const dispose0 = await plugin.setup(makeCtx("dirA", c0, state0))
  await dispose0()
  const rt = runtime() as Record<string, unknown>
  assert.ok(rt, "runtime exists after first instance")
  delete rt.regs
  delete rt.live

  const counters = makeCounters()
  const state: { impls?: Record<string, (input: unknown) => Promise<unknown>>; regs: FakeReg[] } = {
    regs: [],
  }
  const dispose = await plugin.setup(makeCtx("dirA", counters, state))
  assert.equal(counters.registers, 1, "stale-shape runtime is replaced and RPC registered")
  const out = (await state.impls!.listSessions!({})) as { sessions?: unknown[] }
  assert.ok(Array.isArray(out.sessions), "listSessions works on the recreated runtime")
  await dispose()
  delete (globalThis as Record<string, unknown>)[GLOBAL_KEY]
})