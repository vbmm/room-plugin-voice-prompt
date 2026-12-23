import { DEFAULT_MODEL } from "./lib.ts";

export interface ServiceModels {
  id: string;
  displayName: string;
  models: { model: string; displayName: string }[];
}

export interface ModelOption {
  value: string;
  label: string;
}

export interface RankedModel extends ModelOption {
  // Whether the service lists no newer version of the same family.
  newest: boolean;
}

// How heavy each model family is, by its published price per token. Cloudroom's lists carry no price.
const FAMILY_WEIGHT: Record<string, number> = {
  haiku: 0, helium: 0, hydrogen: 0, luna: 0, flash: 0, mini: 0, nano: 0, lite: 0,
  sonnet: 1, neon: 1, sol: 1, terra: 1,
  opus: 2, carbon: 2,
  fable: 3, astra: 3,
};
const UNKNOWN_WEIGHT = 1;
const WEIGHT_NAMES = ["light", "medium", "heavy", "very heavy"];

// A bigger context window and a team of agents are of no use to a rewrite, and both have a plain sibling in the list.
const HIDDEN = /\[1m\]$|orchestrator/;

const words = (text: string) => text.toLowerCase().match(/[a-z]+|\d+/g) ?? [];

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? -1) - (b[i] ?? -1);
    if (difference !== 0) return difference;
  }
  return 0;
}

function describe(model: string) {
  const parts = words(model);
  const family = parts.find((part) => part in FAMILY_WEIGHT);
  return {
    family: family ?? model,
    weightName: family === undefined ? null : WEIGHT_NAMES[FAMILY_WEIGHT[family]],
    weight: family === undefined ? UNKNOWN_WEIGHT : FAMILY_WEIGHT[family],
    version: parts.filter((part) => /^\d/.test(part)).map(Number),
  };
}

// Every model a rewrite can use: light families first, and inside a weight the newest version of each family before
// older ones.
export function rankModels(services: readonly ServiceModels[]): RankedModel[] {
  const entries = services.flatMap((service) => {
    const described = service.models
      .filter(({ model }) => !HIDDEN.test(model))
      .map(({ model, displayName }) => {
        const description = describe(model);
        return {
          value: `${service.id}/${model}`,
          label: [displayName, service.displayName, description.weightName].filter((part) => part !== null).join(" · "),
          ...description,
        };
      });
    return described.map((entry) => ({
      ...entry,
      newerVersions: described.filter(
        (other) => other.family === entry.family && compareVersions(other.version, entry.version) > 0,
      ).length,
    }));
  });
  return entries
    .sort((a, b) => a.weight - b.weight || a.newerVersions - b.newerVersions)
    .map(({ value, label, newerVersions }) => ({ value, label, newest: newerVersions === 0 }));
}

// The menu shows the newest version of each model. Cloudroom drops a stored value that a menu does not list, and refuses
// a menu without its default, so the model to keep and the default stay in it whatever their version.
export function modelOptions(services: readonly ServiceModels[], kept: string | null): ModelOption[] {
  const ranked = rankModels(services);
  // A name typed by hand also brings the model it stands for, so that the plugin can select it.
  const typedFor = kept === null ? null : findModel(kept, ranked);
  const always = [kept, typedFor, DEFAULT_MODEL].filter((value) => value !== null);
  const options = ranked
    .filter(({ value, newest }) => newest || always.includes(value))
    .map(({ value, label }) => ({ value, label }));
  for (const value of new Set(always)) {
    if (!options.some((option) => option.value === value)) options.push({ value, label: `${value} (not listed now)` });
  }
  return options;
}

// The menu entry a hand-typed name stands for, such as "Helium" or "claude-haiku-5-5".
export function findModel(name: string, options: readonly ModelOption[]): string | null {
  const exact = options.find((option) => option.value === name);
  if (exact) return exact.value;
  const typed = words(name).join(" ");
  if (!typed) return null;
  // Whole words, and the whole version: "Haiku 5" is not Haiku 5.5.
  const pattern = new RegExp(`(?:^| )${typed}${/\d$/.test(typed) ? "(?= [a-z]|$)" : "(?= |$)"}`);
  const matches = options.filter((option) => pattern.test(words(`${option.value} ${option.label}`).join(" ")));
  return matches.length === 1 ? matches[0].value : null;
}
