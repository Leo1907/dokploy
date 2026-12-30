import type { AgentConfig } from "./config.ts";

/**
 * Azure OpenAI v1 Responses API client.
 *
 * The v1 route (POST {endpoint}/openai/v1/responses) needs no api-version;
 * the deployment name travels in the "model" field and the key in "api-key".
 * Structured output is enforced with text.format json_schema.
 */
export const responsesUrl = (endpoint: string): string =>
	`${endpoint.replace(/\/+$/, "")}/openai/v1/responses`;

export interface ResponsesCallInput {
	system: string;
	user: string;
	schema: Record<string, unknown>;
	maxOutputTokens: number;
	signal: AbortSignal;
}

export class AzureCallError extends Error {
	readonly status?: number;
	readonly retryable: boolean;

	constructor(message: string, status?: number) {
		super(message);
		this.name = "AzureCallError";
		this.status = status;
		this.retryable =
			status === 429 ||
			status === 500 ||
			status === 502 ||
			status === 503 ||
			status === 504 ||
			status === undefined;
	}
}

const extractOutputText = (payload: unknown): string => {
	if (typeof payload === "object" && payload !== null) {
		const record = payload as Record<string, unknown>;
		if (
			typeof record.output_text === "string" &&
			record.output_text.length > 0
		) {
			return record.output_text;
		}
		if (Array.isArray(record.output)) {
			const parts: string[] = [];
			for (const item of record.output) {
				if (
					typeof item === "object" &&
					item !== null &&
					(item as Record<string, unknown>).type === "message"
				) {
					const content = (item as Record<string, unknown>).content;
					if (Array.isArray(content)) {
						for (const part of content) {
							if (
								typeof part === "object" &&
								part !== null &&
								(part as Record<string, unknown>).type === "output_text"
							) {
								const text = (part as Record<string, unknown>).text;
								if (typeof text === "string") parts.push(text);
							}
						}
					}
				}
			}
			return parts.join("");
		}
	}
	throw new AzureCallError("Responses payload contained no output text");
};

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(signal.reason ?? new Error("aborted"));
			},
			{ once: true },
		);
	});

export const callResponses = async (
	config: AgentConfig,
	input: ResponsesCallInput,
): Promise<string> => {
	const url = responsesUrl(config.azureEndpoint);
	let lastError: unknown;

	for (let attempt = 1; attempt <= config.retryAttempts; attempt++) {
		try {
			const response = await fetch(url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"api-key": config.azureApiKey,
					Authorization: `Bearer ${config.azureApiKey}`,
				},
				body: JSON.stringify({
					model: config.azureDeployment,
					input: [
						{ role: "system", content: input.system },
						{ role: "user", content: input.user },
					],
					max_output_tokens: input.maxOutputTokens,
					store: false,
					text: { format: { type: "json_schema", ...input.schema } },
				}),
				signal: input.signal,
			});

			if (!response.ok) {
				const body = await response.text().catch(() => "");
				const error = new AzureCallError(
					`Azure OpenAI returned ${response.status}: ${body.slice(0, 300)}`,
					response.status,
				);
				if (error.retryable && attempt < config.retryAttempts) {
					const retryAfter = Number(response.headers.get("retry-after"));
					const backoff = Number.isFinite(retryAfter)
						? retryAfter * 1000
						: 2 ** (attempt - 1) * 1000 + Math.random() * 500;
					await sleep(backoff, input.signal);
				}
				lastError = error;
				if (!error.retryable) throw error;
				continue;
			}

			const payload = (await response.json()) as unknown;
			return extractOutputText(payload);
		} catch (error) {
			if (input.signal.aborted) throw error;
			lastError = error;
			if (error instanceof AzureCallError && !error.retryable) throw error;
			if (attempt >= config.retryAttempts) break;
			await sleep(
				2 ** (attempt - 1) * 1000 + Math.random() * 500,
				input.signal,
			);
		}
	}

	throw lastError instanceof Error
		? lastError
		: new AzureCallError("Azure OpenAI call failed");
};

export const parseVerdictJson = (text: string): unknown => {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) {
		throw new AzureCallError("Model response was not JSON");
	}
	return JSON.parse(text.slice(start, end + 1));
};
