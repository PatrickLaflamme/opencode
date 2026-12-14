import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { JudgementTool } from "@opencode/core/tool/plugin/judgement"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin, toolDefinitions } from "./lib/tool"

const judgementToolNode = makeLocationNode({
  name: "test/judgement-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(JudgementTool.Plugin)),
  deps: [Tool.node, Permission.node, LayerNodePlatform.httpClient],
})

const sessionID = Session.ID.make("ses_judgement_test")
const requests: Array<{ readonly url: string; readonly headers: Record<string, string>; readonly body: any }> = []
const assertions: Permission.AssertInput[] = []
let status = 200
let response: unknown = {
  model: "clef-flash",
  answers: { judgement: { type: "noul", noul: 0.82 } },
}

const http = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined
      requests.push({ url: request.url, headers: request.headers, body })
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(response), {
          status,
          headers: { "content-type": "application/json" },
        }),
      )
    }),
  ),
)

const permission = permissionLayer({
  assert: (input) => Effect.sync(() => assertions.push(input)),
})

const toolLayer = (replacements: LayerNode.Replacements = []) =>
  AppNodeBuilder.build(LayerNode.group([Tool.node, judgementToolNode]), [
    Permission.node.replace(permission),
    ...replacements,
  ])

const it = testEffect(toolLayer([LayerNodePlatform.httpClient.replace(http)]))

const reset = () => {
  requests.length = 0
  assertions.length = 0
  status = 200
  response = { model: "clef-flash", answers: { judgement: { type: "noul", noul: 0.82 } } }
}

const call = (input: typeof JudgementTool.Input.Type, id = "call-judgement") => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name: "judgement", input },
})

beforeEach(() => {
  process.env.CLOUDFLARE_ACCOUNT_ID = "account_123"
  process.env.CLOUDFLARE_API_TOKEN = "token_456"
})

afterEach(() => {
  delete process.env.CLOUDFLARE_ACCOUNT_ID
  delete process.env.CLOUDFLARE_API_TOKEN
  delete process.env.CLOUDFLARE_WORKERS_AI_TOKEN
  delete process.env.CLOUDFLARE_API_KEY
})

describe("JudgementTool helpers", () => {
  test("clamps noul and probability answers", () => {
    expect(JudgementTool.probabilityOf({ type: "noul", noul: 1.4 })).toBe(1)
    expect(JudgementTool.probabilityOf({ probability: -0.2 })).toBe(0)
    expect(JudgementTool.probabilityOf(0.4)).toBe(0.4)
    expect(JudgementTool.probabilityOf(undefined)).toBeUndefined()
  })

  test("reads choice confidence from arrays, maps, and the fallback confidence", () => {
    expect(JudgementTool.confidenceOf({ probabilities: [{ value: "ship", probability: 0.7 }] }, "ship")).toBe(0.7)
    expect(JudgementTool.confidenceOf({ probabilities: { ship: 0.8 } }, "ship")).toBe(0.8)
    expect(JudgementTool.confidenceOf({ confidence: 0.6 }, "ship")).toBe(0.6)
    expect(JudgementTool.confidenceOf(undefined, "ship")).toBeUndefined()
  })

  test("requires a question and at least two options", () => {
    const decode = Schema.decodeUnknownSync(JudgementTool.Input)
    expect(decode({ question: "Ship it?" })).toEqual({ question: "Ship it?" })
    expect(() => decode({ question: "" })).toThrow()
    expect(() => decode({ question: "Pick one", options: ["only"] })).toThrow()
  })
})

describe("JudgementTool", () => {
  it.effect("registers the judgement tool on the native tool list", () =>
    Effect.gen(function* () {
      reset()
      const registry = yield* Tool.Service
      expect((yield* toolDefinitions(registry)).map((tool) => tool.name)).toEqual(["judgement", "execute"])
    }),
  )

  it.effect("asks Clef for a choice and reports the selected option", () =>
    Effect.gen(function* () {
      reset()
      response = {
        model: "clef-flash",
        answers: {
          judgement: {
            type: "choice",
            choice: "ship",
            confidence: 0.83,
            probabilities: [
              { value: "ship", probability: 0.83 },
              { value: "hold", probability: 0.17 },
            ],
          },
        },
      }
      const registry = yield* Tool.Service

      expect(
        yield* executeTool(registry, call({ question: "Ship it?", context: "Tests pass.", options: ["ship", "hold"] })),
      ).toMatchObject({
        status: "completed",
        output: { model: "clef-flash", choice: "ship", probability: 0.83 },
      })
      expect(assertions).toMatchObject([
        {
          sessionID,
          action: "judgement",
          resources: ["Ship it?"],
          save: ["*"],
          metadata: { question: "Ship it?", context: "Tests pass.", options: ["ship", "hold"] },
        },
      ])
      expect(requests).toHaveLength(1)
      expect(requests[0]?.url).toBe(
        "https://api.cloudflare.com/client/v4/accounts/account_123/ai/run/@cf/cloudflare/clef-flash",
      )
      expect(requests[0]?.headers.authorization).toBe("Bearer token_456")
      expect(requests[0]?.body).toMatchObject({
        model: "clef-flash",
        state: { request: "Ship it?", context: "Tests pass." },
        questions: {
          judgement: {
            type: "choice",
            instructions: "Ship it?",
            criteria: { ship: "ship", hold: "hold" },
          },
        },
      })
    }),
  )

  it.effect("reads the probability from the REST envelope and uses the stronger model", () =>
    Effect.gen(function* () {
      reset()
      response = { result: { answers: { judgement: { type: "noul", noul: 0.91 } } } }
      const registry = yield* Tool.Service

      expect(yield* executeTool(registry, call({ question: "Is this a new topic?", model: "clef" }))).toMatchObject({
        status: "completed",
        output: { model: "clef", probability: 0.91 },
      })
      expect(requests[0]?.url).toBe(
        "https://api.cloudflare.com/client/v4/accounts/account_123/ai/run/@cf/cloudflare/clef",
      )
      expect(requests[0]?.body).toMatchObject({
        model: "clef",
        state: { request: "Is this a new topic?" },
        questions: { judgement: { type: "noul", instructions: "Is this a new topic?" } },
      })
    }),
  )

  it.effect("reports a missing account id without calling Workers AI", () =>
    Effect.gen(function* () {
      reset()
      delete process.env.CLOUDFLARE_ACCOUNT_ID
      const registry = yield* Tool.Service
      const result = yield* executeTool(registry, call({ question: "Ship it?" }))

      expect(result).toMatchObject({ status: "error" })
      if (result.status !== "error" || !result.error) return
      expect(result.error.message).toContain("CLOUDFLARE_ACCOUNT_ID")
      expect(requests).toHaveLength(0)
    }),
  )

  it.effect("surfaces a non-2xx Workers AI response", () =>
    Effect.gen(function* () {
      reset()
      status = 403
      response = { errors: [{ message: "forbidden" }] }
      const registry = yield* Tool.Service

      expect(yield* executeTool(registry, call({ question: "Ship it?" }))).toMatchObject({
        status: "error",
        error: { message: "Workers AI returned HTTP 403" },
      })
    }),
  )
})
