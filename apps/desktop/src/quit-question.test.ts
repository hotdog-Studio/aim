import { describe, expect, it, vi } from 'vitest';
import { askToQuit } from './quit-question.ts';
import type { QuestionDialog } from './quit-question.ts';
import { QUIT_QUESTION_CANCEL, QUIT_QUESTION_DETAIL, QUIT_QUESTION_MESSAGE, QUIT_QUESTION_QUIT, QUIT_QUESTION_TITLE } from './texts.ts';

const answering = (response: number) => vi.fn<QuestionDialog['showMessageBox']>(async () => ({ response }));

describe('the question Quit asks while an import runs (design 6.6)', () => {
  it('asks "An import is running" with Quit AIM and Cancel, Cancel being both the default and what Escape gives', async () => {
    const showMessageBox = answering(1);
    await askToQuit({ showMessageBox });
    expect(showMessageBox).toHaveBeenCalledExactlyOnceWith({
      type: 'question',
      title: QUIT_QUESTION_TITLE,
      message: 'An import is running',
      detail: QUIT_QUESTION_DETAIL,
      buttons: ['Quit AIM', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    expect([QUIT_QUESTION_MESSAGE, QUIT_QUESTION_QUIT, QUIT_QUESTION_CANCEL]).toEqual(['An import is running', 'Quit AIM', 'Cancel']);
  });

  it('says what quitting does to the import and what the next start does with it, in words from the worker\'s own code', () => {
    expect(QUIT_QUESTION_DETAIL).toContain('first finishes the file AIM is copying now, however long that takes');
    expect(QUIT_QUESTION_DETAIL).not.toContain('half a minute');
    expect(QUIT_QUESTION_DETAIL).toContain('offers Quit now, which stops at once');
    expect(QUIT_QUESTION_DETAIL).toContain('failed (interrupted)');
    expect(QUIT_QUESTION_DETAIL).toContain('The next time AIM starts');
    expect(QUIT_QUESTION_DETAIL).toContain('skips the files already imported');
  });

  it('is yes only for the first button', async () => {
    await expect(askToQuit({ showMessageBox: answering(0) })).resolves.toBe(true);
    await expect(askToQuit({ showMessageBox: answering(1) })).resolves.toBe(false);
    await expect(askToQuit({ showMessageBox: answering(-1) })).resolves.toBe(false);
  });

  it('lets a dialog that fails reject, so the shell can log it and change nothing', async () => {
    const showMessageBox = vi.fn<QuestionDialog['showMessageBox']>(async () => {
      throw new Error('no window');
    });
    await expect(askToQuit({ showMessageBox })).rejects.toThrow('no window');
  });
});
