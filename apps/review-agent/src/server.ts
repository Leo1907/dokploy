import { createReviewAgentServer } from "./app.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
const { server, log } = createReviewAgentServer(config);

server.listen(config.port, () => {
	log(
		`review-agent listening on :${config.port} timeout=${config.timeoutMs}ms concurrency=${config.concurrency}`,
	);
	log(`allowedRoot=${config.allowedRoot} deployment=${config.azureDeployment}`);
});

const shutdown = () => {
	server.close(() => process.exit(0));
	setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
