function formatSpeed(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

export async function activate(ctx) {
  ctx.log.info("token-speed activated");

  ctx.commands.register("noop", () => {});

  ctx.models.onDidGenerate(
    (event) => {
      if (!event || typeof event.outputTokensPerSecond !== "number") return;
      const speed = formatSpeed(event.outputTokensPerSecond);
      if (speed === null) return;

      const details = [];
      details.push(event.phase === "final" ? "本轮平均输出速度" : "实时输出速度");
      if (typeof event.outputTokens === "number") {
        details.push(`${event.outputTokens} tokens`);
      }
      if (typeof event.timeToFirstTokenMs === "number") {
        details.push(`首 token ${(event.timeToFirstTokenMs / 1000).toFixed(2)}s`);
      }

      ctx.slots.update(
        "tps",
        {
          text: `${speed} tok/s`,
          tooltip: details.join(" · "),
          visible: true,
        },
        { sessionId: event.sessionId }
      );
    },
    (error) => {
      ctx.log.warn(`models.onDidGenerate failed: ${error?.message ?? String(error)}`);
    }
  );
}

export async function deactivate() {}
