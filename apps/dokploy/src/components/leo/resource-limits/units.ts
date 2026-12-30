export const formatMemory = (value?: string | null) => {
	const bytes = Number.parseInt(value ?? "", 10);
	if (!Number.isFinite(bytes) || bytes <= 0) return "";
	const gb = bytes / 1024 ** 3;
	return gb >= 1
		? `${+gb.toFixed(2)} GB`
		: `${Math.round(bytes / 1024 ** 2)} MB`;
};

export const formatCpu = (value?: string | null) => {
	const nanos = Number.parseInt(value ?? "", 10);
	if (!Number.isFinite(nanos) || nanos <= 0) return "";
	return `${+(nanos / 1e9).toFixed(2)} CPU`;
};
