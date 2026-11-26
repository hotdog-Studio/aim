// A good run of scripts/deb-install-test.sh as the text it prints, for the tests of scripts/deb-install.mjs and scripts/preflight-deb.mjs (not a test itself): what each step prints in a container where everything held,
// written by hand from what the script's commands print (a real run replaces it as the source of truth: the first run of preflight:deb shows each step's real text).
import { cannotTellSentence, parseSteps, refusalSentence, TEST_USER } from './deb-install.mjs';

export const VERSION = '1.19.8';
export const PID = '317';
export const OPTIONS = { distro: 'debian:12', osPattern: /^Debian GNU\/Linux 12 /, version: VERSION, nodeVersion: '24.22.3', buildDangling: new Set(['resources/aim/tools/linux-x64/hugin/lib/gone.so']), dropCapability: true };
export const UBUNTU = { ...OPTIONS, distro: 'ubuntu:24.04', osPattern: /^Ubuntu 24\.04/, dropCapability: false };

/** What a good run prints, step by step: `[output, exit code]` for each name of STEP_NAMES. */
export function goodSteps() {
  const ldd = '\tlinux-vdso.so.1 (0x00007ffd)\n\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f)';
  return new Map([
    ['os', ['OS Debian GNU/Linux 12 (bookworm)\nARCH amd64\nUID 0\nCapEff:\t00000000a80c25fb', 0]],
    ['tools', ['TOOL setsid /usr/bin/setsid\nTOOL timeout /usr/bin/timeout\nTOOL setpriv /usr/bin/setpriv\nTOOL env /usr/bin/env\nTOOL perl /usr/bin/perl\nABSOLUTE /usr/bin/env ok\nABSOLUTE /usr/bin/perl ok', 0]],
    ['apt-update', ['Hit:1 http://deb.debian.org/debian bookworm InRelease\nReading package lists...', 0]],
    ['policy', ['', 0]],
    ['install', ['Setting up aim (1.19.8) ...', 0]],
    ['state', [`STATE install ok installed|${VERSION}`, 0]],
    ['program', ['PROGRAM executable\nLINK /opt/AIM/aim\nSHA ' + 'a'.repeat(64), 0]],
    ['ldd', [`ELF /opt/AIM/aim\n${ldd}\nELF /opt/AIM/chrome-sandbox\n${ldd}\nELF /opt/AIM/libffmpeg.so\n${ldd}\nELF-COUNT 3`, 0]],
    ['sandbox', ['RULE set-uid 4755\nMODE 4755 root:root', 0]],
    ['node', ['v24.22.3', 0]],
    ['dangling', ['/opt/AIM/resources/aim/tools/linux-x64/hugin/lib/gone.so\nDANGLING-DONE', 0]],
    ['reinstall-idle', ['Setting up aim (1.19.8) ...', 0]],
    ['control-scripts', ['', 0]],
    ['idle-preinst', ['', 0]],
    ['idle-prerm', ['', 0]],
    ['user', [`USER ${TEST_USER} 1000 /home/${TEST_USER}\nDATA /home/${TEST_USER}/.local/share/aim/library.db`, 0]],
    ['zombie', ['ZOMBIE 215 parent=213', 0]],
    ['zombie-preinst', ['', 0]],
    ['zombie-prerm', ['', 0]],
    ['zombie-end', ['ZOMBIE-NOW  none', 0]],
    ['switch', [`uid=1000(${TEST_USER}) gid=1000(${TEST_USER}) groups=1000(${TEST_USER})`, 0]],
    ['standin', [`STANDIN ${PID}\nUid:\t1000\t1000\t1000\t1000\nState:\tS (sleeping)`, 0]],
    ['standin-install', [`dpkg: error processing archive /tmp/aim-deb/aim.deb (--install):\n new aim package pre-installation script subprocess returned error exit status 1\n${refusalSentence(TEST_USER)}\nE: Sub-process /usr/bin/dpkg returned an error code (1)`, 100]],
    ['standin-install-state', [`ALIVE ${PID}\nState:\tS (sleeping)\nSigPnd:\t0000000000000000\nShdPnd:\t0000000000000000\nSTATE install ok installed|${VERSION}\nLINK /opt/AIM/aim`, 0]],
    ['standin-remove', [`dpkg: error processing package aim (--remove):\n ${refusalSentence(TEST_USER)}\nE: Sub-process /usr/bin/dpkg returned an error code (1)`, 100]],
    ['standin-remove-state', [`ALIVE ${PID}\nState:\tS (sleeping)\nSigPnd:\t0000000000000000\nShdPnd:\t0000000000000000\nSTATE install ok installed|${VERSION}\nLINK /opt/AIM/aim`, 0]],
    ['nocap-caps', ['CapEff:\t00000000a80425fb', 0]],
    ['nocap-preinst', [cannotTellSentence(PID), 1]],
    ['nocap-prerm', [cannotTellSentence(PID), 1]],
    ['standin-end', [`GONE ${PID}`, 0]],
    ['clean-install', ['Setting up aim (1.19.8) ...', 0]],
    ['clean-program', ['PROGRAM executable\nLINK /opt/AIM/aim\nSHA ' + 'a'.repeat(64), 0]],
    ['remove', ['Removing aim (1.19.8) ...', 0]],
    ['remove-left', [`GONE /opt/AIM\nGONE /usr/bin/aim\nGONE /usr/share/applications/aim.desktop\nDATA precious ${VERSION}\nSTATE deinstall ok config-files`, 0]],
    ['purge', ['Purging configuration files for aim (1.19.8) ...', 0]],
    ['purge-left', [`GONE /opt/AIM\nGONE /usr/bin/aim\nGONE /usr/share/applications/aim.desktop\nDATA precious ${VERSION}\ndpkg-query: no packages found matching aim`, 1]],
  ]);
}

/** The text of the script's output for these steps (a step with `undefined` as its exit code has no end marker). */
export function stepsText(map) {
  const end = (name, rc) => (rc === undefined ? '' : '@@RC ' + name + ' ' + rc + '\n');
  return [...map].map(([name, [out, rc]]) => `\n@@STEP ${name}\n${out}\n${end(name, rc)}`).join('') + '\n@@DONE\n';
}

/** What `parseSteps` makes of it. */
export const stepsOf = (map) => parseSteps(stepsText(map));

