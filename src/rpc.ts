// RPC contract of the live-review plugin.
// The server side registers the implementation (src/server/index.ts),
// the GUI side calls methods via Server.RpcAsync("live-review", …)
// and listens for the updated event via Server.OnEvent("rpc.live-review.").
//
// WARNING: the GUI cannot import this file (it only loads its gui/ folder).
// Method names and data shapes are duplicated in gui/state.ts - change them
// consistently in both places.

import { Rpc } from "@opencode/plugin/rpc"

const emptyObject = { type: "object", additionalProperties: false } as const

export const LiveReview = Rpc.define({
  id: "live-review",
  methods: {
    // List of known sessions (including those restored after restart).
    listSessions: {
      input: emptyObject,
      output: {
        type: "object",
        properties: {
          sessions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                sessionId: { type: "string" },
                parentID: { type: ["string", "null"] },
                title: { type: ["string", "null"] },
                directory: { type: ["string", "null"] },
                isRoot: { type: "boolean" },
                lastActivityAt: { type: ["number", "null"] },
                agent: { type: ["string", "null"] },
                model: {
                  type: ["object", "null"],
                  properties: {
                    providerID: { type: "string" },
                    id: { type: "string" },
                    variant: { type: ["string", "null"] },
                  },
                  additionalProperties: false,
                },
                changeCount: { type: "number" },
                toolCount: { type: "number" },
              },
              required: ["sessionId", "isRoot", "changeCount", "toolCount"],
              additionalProperties: false,
            },
          },
        },
        required: ["sessions"],
        additionalProperties: false,
      },
    },

    // Full session state snapshot + aggregated metrics.
    snapshot: {
      input: {
        type: "object",
        properties: { sessionId: { type: "string" } },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          session: { type: ["object", "null"] },
          metrics: { type: ["object", "null"] },
        },
        required: ["session", "metrics"],
        additionalProperties: false,
      },
    },

    // Incremental file changes (after seq).
    changes: {
      input: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          afterSeq: { type: ["number", "null"] },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          changes: { type: "array", items: { type: "object" } },
          seq: { type: "number" },
        },
        required: ["changes", "seq"],
        additionalProperties: false,
      },
    },

    // Clear history.
    clear: {
      input: {
        type: "object",
        properties: {
          sessionId: { type: ["string", "null"] },
          all: { type: ["boolean", "null"] },
        },
        additionalProperties: false,
      },
      output: emptyObject,
    },

    // Settings: get (no patch) or set (with patch).
    settings: {
      input: {
        type: "object",
        properties: {
          patch: { type: ["object", "null"], additionalProperties: true },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { settings: { type: "object", additionalProperties: true } },
        required: ["settings"],
        additionalProperties: false,
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          kind: { type: "string" },
          seq: { type: "number" },
        },
        required: ["sessionId", "kind", "seq"],
        additionalProperties: false,
      },
    },
  },
})