import { icons } from "./ui.tsx";

export interface ObjectiveDraft {
  key: string;
  label: string;
  body: string;
}

let nextObjectiveKey = 1;

export const newObjectiveDraft = (): ObjectiveDraft => ({
  key: `objective-${nextObjectiveKey++}`,
  label: "",
  body: "",
});

export const objectivePayloads = (objectives: ObjectiveDraft[]) => objectives
  .filter((objective) => objective.body.trim())
  .map((objective) => ({ label: objective.label.trim() || null, body: objective.body.trim() }));

export const objectiveDraftsValid = (objectives: ObjectiveDraft[]) => objectives.every(
  (objective) => !objective.label.trim() || Boolean(objective.body.trim()),
);

export function ObjectiveFields({
  objectives,
  onChange,
  max = 20,
}: {
  objectives: ObjectiveDraft[];
  onChange(objectives: ObjectiveDraft[]): void;
  max?: number;
}) {
  const update = (index: number, patch: Partial<ObjectiveDraft>) => onChange(
    objectives.map((objective, at) => at === index ? { ...objective, ...patch } : objective),
  );
  return (
    <div className="objective-fields">
      {objectives.map((objective, index) => (
        <fieldset className="objective-field" key={objective.key}>
          <legend>
            Research objective {index + 1}
            <button type="button" className="icon-button tiny" aria-label={`Remove research objective ${index + 1}`} onClick={() => onChange(objectives.filter((_item, at) => at !== index))}>{icons.close}</button>
          </legend>
          <label>Short title <input value={objective.label} onChange={(event) => update(index, { label: event.target.value })} maxLength={200} placeholder="Optional" /></label>
          <label>Objective <textarea rows={3} value={objective.body} onChange={(event) => update(index, { body: event.target.value })} required={Boolean(objective.label.trim())} maxLength={100_000} placeholder="What should this research ultimately accomplish?" /></label>
        </fieldset>
      ))}
      {objectives.length < max ? (
        <button type="button" className="link objective-add" onClick={() => onChange([...objectives, newObjectiveDraft()])}>{icons.plus} Add a research objective</button>
      ) : null}
    </div>
  );
}
