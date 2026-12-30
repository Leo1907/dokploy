export interface AgentConfig {
	port: number;
	token: string;
	allowedRoot: string;
	azureEndpoint: string;
	azureApiKey: string;
	azureDeployment: string;
	concurrency: number;
	batchConcurrency: number;
	timeoutMs: number;
	maxFiles: number;
	maxFileChars: number;
	maxTotalChars: number;
	batchChars: number;
	maxFindings: number;
	retryAttempts: number;
}

const required = (value: string | undefined, name: string): string => {
	if (!value) {
		throw new Error(`Missing required environment variable ${name}`);
	}
	return value;
};

const int = (value: string | undefined, fallback: number): number => {
	const parsed = Number.parseInt(value ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const loadConfig = (): AgentConfig => {
	const endpoint = required(
		process.env.AZURE_OPENAI_ENDPOINT,
		"AZURE_OPENAI_ENDPOINT",
	);
	const apiKey = required(
		process.env.AZURE_OPENAI_API_KEY,
		"AZURE_OPENAI_API_KEY",
	);
	return {
		port: int(process.env.AGENT_PORT, 8080),
		token: required(process.env.AGENT_TOKEN, "AGENT_TOKEN"),
		allowedRoot: required(process.env.AGENT_ALLOWED_ROOT, "AGENT_ALLOWED_ROOT"),
		azureEndpoint: endpoint.replace(/\/+$/, ""),
		azureApiKey: apiKey,
		azureDeployment: required(
			process.env.AZURE_OPENAI_DEPLOYMENT,
			"AZURE_OPENAI_DEPLOYMENT",
		),
		concurrency: int(process.env.AGENT_MAX_CONCURRENCY, 2),
		timeoutMs: int(process.env.AGENT_TIMEOUT_MS, 180_000),
		maxFiles: int(process.env.AGENT_MAX_FILES, 400),
		maxFileChars: int(process.env.AGENT_MAX_FILE_CHARS, 24_000),
		maxTotalChars: int(process.env.AGENT_MAX_TOTAL_CHARS, 240_000),
		batchChars: int(process.env.AGENT_BATCH_CHARS, 30_000),
		batchConcurrency: int(process.env.AGENT_BATCH_CONCURRENCY, 3),
		maxFindings: int(process.env.AGENT_MAX_FINDINGS, 10),
		retryAttempts: int(process.env.AGENT_RETRY_ATTEMPTS, 4),
	};
};
