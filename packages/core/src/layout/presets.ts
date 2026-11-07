export const LAYOUT_PRESETS = {
  flat: { name: 'Flat', folderTemplate: '' },
  year_month: { name: 'Year / Month', folderTemplate: '{YYYY}/{MM}' },
  year_month_name: { name: 'Year / Month name', folderTemplate: '{YYYY}/{MM} {MMMM}' },
  month_year: { name: 'Month-Year', folderTemplate: '{MM}-{YY}' },
  year_date: { name: 'Year / Date', folderTemplate: '{YYYY}/{YYYY}-{MM}-{DD}' },
  year_month_day: { name: 'Year / Month / Day', folderTemplate: '{YYYY}/{MM}/{DD}' },
  camera_year_month: { name: 'Camera / Year / Month', folderTemplate: '{camera}/{YYYY}/{MM}' },
  card_date: { name: 'Card / Date', folderTemplate: '{card}/{date}' },
  import_batch: { name: 'Import batch', folderTemplate: '{import_date} {card}' },
  // The card's tree beneath a folder per import (Task 96): `resolvePath` ignores `split_kind` and `raw_subfolder` for it.
  card_mirror: { name: 'Card mirror', folderTemplate: '{import_date} {card}/{card_path}' },
  custom: { name: 'Custom', folderTemplate: '' },
} as const satisfies Record<string, { name: string; folderTemplate: string }>;

export type PresetId = keyof typeof LAYOUT_PRESETS;

export const PRESET_IDS = Object.keys(LAYOUT_PRESETS) as [PresetId, ...PresetId[]];
