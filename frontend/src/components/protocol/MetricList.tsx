import { LabelWithHint } from "./LabelWithHint.tsx";

export type Metric = {
  label: string;
  value: string;
  hint?: string;
};

export function MetricList({ metrics }: { metrics: Metric[] }) {
  return (
    <dl className="lucent-metrics grid gap-4 sm:grid-cols-2">
      {metrics.map((metric) => (
        <div key={metric.label} className="flex min-w-0 flex-col gap-1">
          <dt>
            <LabelWithHint label={metric.label} hint={metric.hint} />
          </dt>
          <dd className="font-medium break-words">{metric.value}</dd>
        </div>
      ))}
    </dl>
  );
}
