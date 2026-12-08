const CONTROL_TIMEOUT_MS = 10_000;

export async function checkRsshubHealth(rsshubBaseUrl, { fetchImpl = fetch } = {}) {
  if (!rsshubBaseUrl) return null;
  try {
    const res = await fetchImpl(`${rsshubBaseUrl.replace(/\/+$/, "")}/healthz`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function syncWithControlPlane({
  baseUrl,
  syncToken,
  workerVersion = "0.2.0",
  nextScheduledAt = null,
  rsshubHealthy = null,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/api/internal/content-ingestor/sync`, {
    method: "POST",
    signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${syncToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      workerVersion,
      nextScheduledAt,
      rsshubHealthy,
    }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.success === false) {
    throw new Error(`控制面同步失败 (${res.status}): ${body?.error ?? "unknown"}`);
  }
  return {
    config: body.config ?? null,
    pendingTrigger: body.pendingTrigger ?? null,
  };
}

export async function reportToControlPlane({
  baseUrl,
  syncToken,
  report,
  fetchImpl = fetch,
}) {
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/api/internal/content-ingestor/report`, {
    method: "POST",
    signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${syncToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(report),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.success === false) {
    throw new Error(`运行上报失败 (${res.status}): ${body?.error ?? "unknown"}`);
  }
  return body;
}
