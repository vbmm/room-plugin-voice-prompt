import { DEFAULT_MODEL } from "./lib.ts";
export interface ServiceModels { id: string; displayName: string; models: { model: string; displayName: string }[] }
export interface ModelOption { value: string; label: string }
export const rankModels = (_services: readonly ServiceModels[]): ModelOption[] => [];
export const modelOptions = (_services: readonly ServiceModels[], _unlisted: string | null): ModelOption[] => [{ value: DEFAULT_MODEL, label: "" }];
export const findModel = (_name: string, _options: readonly ModelOption[]): string | null => null;
