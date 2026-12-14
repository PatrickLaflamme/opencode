export * as JudgementTool from "./judgement.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Permission } from "../../permission.js"

export const name = "judgement"

export const description = `Ask Clef, Cloudflare's decision model on Workers AI, for a calibrated judgement.

Use this when a decision is genuinely uncertain and a probability or a forced choice would help more than your own guess. Clef answers exactly one question over the state you provide. It does not generate prose, follow up, or browse.

With options, Clef picks one option and returns its confidence. Without options, it returns the probability that the answer is yes.

The call goes directly to Workers AI. It needs CLOUDFLARE_ACCOUNT_ID and a Workers AI token in CLOUDFLARE_API_TOKEN, CLOUDFLARE_WORKERS_AI_TOKEN, or CLOUDFLARE_API_KEY.`

const Models = {
  "clef-flash": "@cf/cloudflare/clef-flash",
  clef: "@cf/cloudflare/clef",
} as const

export const Input = Schema.Struct({
  question: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "The single question Clef should answer.",
  }),
  context: Schema.optionalKey(Schema.String).annotate({
    description: "Facts, state, or text to judge. Keep it focused; Clef weights everything you send.",
  }),
  options: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(2)),
  ).annotate({
    description:
      "Candidate answers. When set, Clef must choose one and returns confidence. Omit to get the probability that the answer is yes.",
  }),
  model: Schema.optionalKey(Schema.Literals(["clef-flash", "clef"])).annotate({
    description: "Clef variant. clef-flash (9B, default) is faster; clef (27B) is slower and stronger.",
  }),
})

export const Output = Schema.Struct({
  model: Schema.String.annotate({ description: "Model that served the judgement." }),
  choice: Schema.optionalKey(Schema.String).annotate({
    description: "The option Clef chose, when options were supplied.",
  }),
  probability: Schema.Number.annotate({
    description: "Confidence in the choice, or the probability that the answer is yes.",
  }),
})

const Answer = Schema.Union([
  Schema.Struct({
    type: Schema.optionalKey(Schema.String),
    noul: Schema.optionalKey(Schema.Number),
    probability: Schema.optionalKey(Schema.Number),
    choice: Schema.optionalKey(Schema.String),
    confidence: Schema.optionalKey(Schema.Number),
    probabilities: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Number,
])
type Answer = typeof Answer.Type

const Response = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  answers: Schema.optionalKey(Schema.Record(Schema.String, Answer)),
  result: Schema.optionalKey(Schema.Struct({ answers: Schema.Record(Schema.String, Answer) })),
})

const Payload = Schema.Struct({
  model: Schema.String,
  state: Schema.Struct({
    request: Schema.String,
    context: Schema.optionalKey(Schema.String),
  }),
  questions: Schema.Record(Schema.String, Schema.Unknown),
})

const clamp = (value: number) => Math.min(1, Math.max(0, value))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function probabilityOf(answer: Answer | undefined) {
  if (typeof answer === "number") return clamp(answer)
  if (!answer) return undefined
  if (typeof answer.noul === "number") return clamp(answer.noul)
  if (typeof answer.probability === "number") return clamp(answer.probability)
  return undefined
}

export function confidenceOf(answer: Answer | undefined, choice: string) {
  if (typeof answer === "number" || !answer) return undefined
  const probabilities = answer.probabilities
  if (Array.isArray(probabilities)) {
    const match = probabilities.find((entry) => isRecord(entry) && entry.value === choice)
    if (isRecord(match) && typeof match.probability === "number") return clamp(match.probability)
  }
  if (isRecord(probabilities) && typeof probabilities[choice] === "number") return clamp(probabilities[choice])
  if (typeof answer.confidence === "number") return clamp(answer.confidence)
  return undefined
}

export const Plugin = {
  id: "opencode.tool.judgement",
  effect: Effect.fn("JudgementTool.Plugin")(function* (ctx: Context) {
    const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: name,
                resources: [input.question],
                save: ["*"],
                metadata: input,
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.messageID, id: context.id },
              })

              const account = process.env.CLOUDFLARE_ACCOUNT_ID
              if (!account) {
                return yield* new ToolFailure({
                  message: "CLOUDFLARE_ACCOUNT_ID is not set, so the judgement tool cannot reach Workers AI",
                })
              }
              const token =
                process.env.CLOUDFLARE_API_TOKEN ??
                process.env.CLOUDFLARE_WORKERS_AI_TOKEN ??
                process.env.CLOUDFLARE_API_KEY
              if (!token) {
                return yield* new ToolFailure({
                  message:
                    "No Workers AI token found. Set CLOUDFLARE_API_TOKEN, CLOUDFLARE_WORKERS_AI_TOKEN, or CLOUDFLARE_API_KEY",
                })
              }

              const model = input.model ?? "clef-flash"
              const payload = {
                model,
                state: {
                  request: input.question,
                  ...(input.context === undefined ? {} : { context: input.context }),
                },
                questions: {
                  judgement: input.options
                    ? {
                        type: "choice",
                        instructions: input.question,
                        criteria: Object.fromEntries(input.options.map((option) => [option, option])),
                      }
                    : { type: "noul", instructions: input.question },
                },
              }
              const request = yield* HttpClientRequest.post(
                `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${Models[model]}`,
              ).pipe(
                HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
                HttpClientRequest.schemaBodyJson(Payload)(payload),
              )
              const response = yield* http.execute(request).pipe(
                Effect.mapError(
                  (error) =>
                    new ToolFailure({
                      message:
                        HttpClientError.isHttpClientError(error) && error.response
                          ? `Workers AI returned HTTP ${error.response.status}`
                          : "Unable to reach Workers AI",
                    }),
                ),
              )
              const body = yield* HttpClientResponse.schemaBodyJson(Response)(response).pipe(
                Effect.mapError(
                  () => new ToolFailure({ message: "Workers AI returned a response Clef could not parse" }),
                ),
              )
              const answer = (body.answers ?? body.result?.answers ?? {}).judgement
              const served = body.model ?? model

              if (input.options) {
                const choice = typeof answer === "number" ? undefined : answer?.choice
                if (!choice) {
                  return yield* new ToolFailure({ message: "Clef returned no choice for the supplied options" })
                }
                const probability = confidenceOf(answer, choice) ?? 0
                return {
                  output: { model: served, choice, probability },
                  content: `Clef judged ${JSON.stringify(input.question)} as ${JSON.stringify(choice)} with confidence ${probability.toFixed(2)} (${served}).`,
                  metadata: { model: served, choice, probability },
                }
              }

              const probability = probabilityOf(answer)
              if (probability === undefined) {
                return yield* new ToolFailure({ message: "Clef returned no probability for the question" })
              }
              return {
                output: { model: served, probability },
                content: `Clef judged ${JSON.stringify(input.question)} at ${probability.toFixed(2)} (the probability that the answer is yes) using ${served}.`,
                metadata: { model: served, probability },
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure
                  ? error
                  : new ToolFailure({ message: "Unable to ask Clef for a judgement", error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
