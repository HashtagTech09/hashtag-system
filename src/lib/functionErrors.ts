/** Read the `error` text an edge function returned with a non-2xx status. */
export async function getFunctionErrorMessage(functionErr: any, fallback = "Request failed"): Promise<string> {
  const context = functionErr?.context;
  if (context && typeof context.json === "function") {
    try {
      const body = await context.json();
      if (body?.error) return body.error;
    } catch (_) {
      // Fall through to the generic function error message.
    }
  }
  return functionErr?.message || fallback;
}
