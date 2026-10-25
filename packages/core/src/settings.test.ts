import { DEFAULT_EXTENSIONS, defaultSettings, parseExtensions, parseSettings, settingsFromEnv } from './settings.ts';

test('defaults match the spec table', () => {
  const s = defaultSettings();
  expect(s.general).toEqual({
    auto_import: true, require_dcim: true, unmount_when_done: true, extensions: DEFAULT_EXTENSIONS,
    poll_interval_s: 3, max_concurrent_jobs: 2, ask_on_new_card: false, thumbnails: true, thumb_size: 160,
  });
  expect(s.exporters).toEqual([]);
});
test('parseSettings keeps an exporter instance with an unknown type', () => {
  const s = parseSettings({ version: 1, exporters: [{ id: 'a', type: 'gone', name: 'Old', config: {} }] });
  expect(s.exporters[0].type).toBe('gone');
});
test('parseSettings migrates a legacy flat document', () => {
  expect(parseSettings({ auto_import: false }).general.auto_import).toBe(false);
});
test('parseSettings drops unknown keys without throwing', () => {
  expect(() => parseSettings({ version: 1, future_key: 1 })).not.toThrow();
});
test('parseSettings treats non-object input as defaults', () => {
  expect(parseSettings(null)).toEqual(defaultSettings());
  expect(parseSettings('x')).toEqual(defaultSettings());
});
test('settingsFromEnv reads typed values', () => {
  expect(settingsFromEnv({ AIM_AUTO_IMPORT: 'false', AIM_POLL_INTERVAL_S: '5' })).toEqual({ auto_import: false, poll_interval_s: 5 });
});
test('parseExtensions normalises', () => {
  expect([...parseExtensions('JPG, .arw mp4')]).toEqual(['jpg', 'arw', 'mp4']);
});
