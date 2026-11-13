// The only code of the helper that writes on the PC (Task 204): the real ILocalFiles of the copy loop. It is small on purpose, and a
// source test (apps/worker/src/win-helper-wpd-source.test.ts) pins its shape:
//   * a file is only ever created as "<name>.part", with FileMode.CreateNew: an existing file or folder of that name makes the
//     create fail, so nothing is ever opened over a file that was there;
//   * a rename needs a ".part" source and a target that does not exist (File.Move itself refuses to replace one, and the check
//     before it says so first);
//   * the only delete is of a ".part" file, which the copy loop calls for a .part it created itself.
// A device file never reaches the PC under its final name until all its bytes are there and their count is the device's.
using System;
using System.IO;

namespace AimHelper
{
    internal sealed class LocalFiles : ILocalFiles
    {
        private const string PartSuffix = CopyEngine.PartSuffix;

        /// <summary>A file stream whose Flush goes through to the disk, so a rename follows bytes that are really written.</summary>
        private sealed class PartStream : FileStream
        {
            public PartStream(string path) : base(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read, 81920)
            {
            }

            public override void Flush()
            {
                base.Flush(true);
            }
        }

        public bool Exists(string path)
        {
            return File.Exists(path) || Directory.Exists(path);
        }

        public Stream CreateNew(string path)
        {
            if (!path.EndsWith(PartSuffix, StringComparison.Ordinal))
            {
                throw new ArgumentException("only a .part file is created: " + path);
            }
            return new PartStream(path);
        }

        public void Rename(string from, string to)
        {
            if (!from.EndsWith(PartSuffix, StringComparison.Ordinal))
            {
                throw new ArgumentException("only a .part file is renamed: " + from);
            }
            if (File.Exists(to) || Directory.Exists(to))
            {
                throw new IOException("a file of that name exists: " + to);
            }
            File.Move(from, to);
        }

        public void Delete(string path)
        {
            if (!path.EndsWith(PartSuffix, StringComparison.Ordinal))
            {
                throw new ArgumentException("only a .part file is deleted: " + path);
            }
            File.Delete(path);
        }

        public void EnsureDirectory(string path)
        {
            Directory.CreateDirectory(path);
        }
    }
}
