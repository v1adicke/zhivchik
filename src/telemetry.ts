import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";

let telemetrySdk: NodeSDK | undefined;

function envFlag(name: string, defaultValue = false): boolean {
  const value = process.env[name];
  if (value == null) {
    return defaultValue;
  }

  return value === "1" || value.toLowerCase() === "true";
}

export function isAiTelemetryEnabled(): boolean {
  return envFlag("AI_TELEMETRY_ENABLED");
}

export function shouldRecordAiTelemetryInputs(): boolean {
  return envFlag("AI_TELEMETRY_RECORD_INPUTS");
}

export function shouldRecordAiTelemetryOutputs(): boolean {
  return envFlag("AI_TELEMETRY_RECORD_OUTPUTS");
}

export function initializeTelemetry(): void {
  if (!isAiTelemetryEnabled()) {
    return;
  }

  const hasOtlpEndpoint = Boolean(
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
  );

  if (!hasOtlpEndpoint) {
    console.warn(
      "[telemetry] AI telemetry is enabled, but no OTLP endpoint is configured.",
    );
    return;
  }

  telemetrySdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? "persona-bot",
    traceExporter: new OTLPTraceExporter(),
  });
  telemetrySdk.start();
}

export async function shutdownTelemetry(): Promise<void> {
  await telemetrySdk?.shutdown();
}
