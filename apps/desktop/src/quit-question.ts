// The question Quit asks while an import runs (design 6.6). Plain logic: the system's message box comes in as a parameter (in main.ts it is
// Electron's `dialog.showMessageBox` on the app's window), and nothing here loads Electron.
import { QUIT_QUESTION_CANCEL, QUIT_QUESTION_DETAIL, QUIT_QUESTION_MESSAGE, QUIT_QUESTION_QUIT, QUIT_QUESTION_TITLE } from './texts.ts';

/** The options of Electron's `showMessageBox` that the question uses. */
export interface QuestionOptions {
  type: 'question';
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
}

/** The part of Electron's `dialog` that the question uses, already bound to the app's window. */
export interface QuestionDialog {
  showMessageBox: (options: QuestionOptions) => Promise<{ response: number }>;
}

/** The buttons, in order. The first one quits; the second is Cancel, which is the default button and the one Escape gives. */
const QUIT_BUTTON = 0;
const CANCEL_BUTTON = 1;

/** Asks whether to quit while an import runs. True only when the user chose Quit AIM; a dialog that fails rejects. */
export async function askToQuit(dialog: QuestionDialog): Promise<boolean> {
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: QUIT_QUESTION_TITLE,
    message: QUIT_QUESTION_MESSAGE,
    detail: QUIT_QUESTION_DETAIL,
    buttons: [QUIT_QUESTION_QUIT, QUIT_QUESTION_CANCEL],
    defaultId: CANCEL_BUTTON,
    cancelId: CANCEL_BUTTON,
    noLink: true,
  });
  return response === QUIT_BUTTON;
}
