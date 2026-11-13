# How the HEIC files in this folder were made (see README.md): the Windows HEIF encoder, through the Windows Imaging Component, on a
# Windows 11 machine with the "HEIF Image Extensions" and "HEVC Video Extensions" from the Store. WPF's BitmapEncoder cannot save with
# this encoder (its stream wrapper fails), so this talks to the WIC COM interfaces directly. Not part of any test or build.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File wic-encode.ps1 -Out scene-320.heic -Width 320 -Height 240
#   powershell -NoProfile -ExecutionPolicy Bypass -File wic-encode.ps1 -Out scene-grid.heic -Width 2048 -Height 1536
#   powershell -NoProfile -ExecutionPolicy Bypass -File wic-encode.ps1 -Out scene-two.heic -Width 320 -Height 240 -Frames 2
param([string]$Out, [int]$Width = 320, [int]$Height = 240, [int]$Frames = 1)
$code = @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("135FF860-22B7-4DDF-B0F6-218F4F299A43"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWICStream {
  void Read(); void Write(); void Seek(); void SetSize(); void CopyTo(); void Commit(); void Revert();
  void LockRegion(); void UnlockRegion(); void Stat(); void Clone();
  void InitializeFromIStream(IntPtr p);
  void InitializeFromFilename([MarshalAs(UnmanagedType.LPWStr)] string name, uint access);
}

[ComImport, Guid("00000103-A8F2-4877-BA0A-FD2B6645FB94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWICBitmapEncoder {
  void Initialize(IWICStream stream, int cache);
  void GetContainerFormat(); void GetEncoderInfo(); void SetColorContexts(); void SetPalette(); void SetThumbnail(); void SetPreview();
  void CreateNewFrame(out IWICBitmapFrameEncode frame, ref IntPtr props);
  void Commit();
  void GetMetadataQueryWriter();
}

[ComImport, Guid("00000105-A8F2-4877-BA0A-FD2B6645FB94"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWICBitmapFrameEncode {
  void Initialize(IntPtr props);
  void SetSize(uint w, uint h);
  void SetResolution(double x, double y);
  void SetPixelFormat(ref Guid fmt);
  void SetColorContexts(); void SetPalette(); void SetThumbnail();
  void WritePixels(uint lines, uint stride, uint size, [MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 2)] byte[] pixels);
  void WriteSource();
  void Commit();
  void GetMetadataQueryWriter();
}

[ComImport, Guid("EC5EC8A9-C395-4314-9C77-54D7A935FF70"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IWICImagingFactory {
  void CreateDecoderFromFilename(); void CreateDecoderFromStream(); void CreateDecoderFromFileHandle(); void CreateComponentInfo(); void CreateDecoder();
  void CreateEncoder(ref Guid container, IntPtr vendor, out IWICBitmapEncoder enc);
  void CreatePalette(); void CreateFormatConverter(); void CreateBitmapScaler(); void CreateBitmapClipper(); void CreateBitmapFlipRotator();
  void CreateStream(out IWICStream stream);
}

public static class Wic {
  // The scene every AIM HEIC test shows: red on the left half, blue top right, green bottom right (BGRA).
  public static byte[] Scene(int w, int h) {
    var px = new byte[(long)w * h * 4];
    for (int y = 0; y < h; y++) {
      for (int x = 0; x < w; x++) {
        int r, g, b;
        if (x < w / 2) { r = 220; g = 30; b = 30; } else if (y < h / 2) { r = 30; g = 30; b = 220; } else { r = 30; g = 200; b = 30; }
        long i = ((long)y * w + x) * 4;
        px[i] = (byte)b; px[i + 1] = (byte)g; px[i + 2] = (byte)r; px[i + 3] = 255;
      }
    }
    return px;
  }
  public static void Write(string path, int w, int h, byte[] bgra, int frames) {
    var factory = (IWICImagingFactory)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("CACAF262-9370-4615-A13B-9F5539DA4C0A")));
    IWICBitmapEncoder enc;
    var heif = new Guid("e1e62521-6787-405b-a339-500715b5763f");
    factory.CreateEncoder(ref heif, IntPtr.Zero, out enc);
    IWICStream stream;
    factory.CreateStream(out stream);
    stream.InitializeFromFilename(path, 0x40000000);
    enc.Initialize(stream, 2);
    for (int f = 0; f < frames; f++) {
      IWICBitmapFrameEncode frame;
      IntPtr props = IntPtr.Zero;
      enc.CreateNewFrame(out frame, ref props);
      frame.Initialize(IntPtr.Zero);
      frame.SetSize((uint)w, (uint)h);
      var fmt = new Guid("6fddc324-4e03-4bfe-b185-3d77768dc90f"); // 32bppBGRA; the encoder takes it as 24bppBGR
      frame.SetPixelFormat(ref fmt);
      frame.WritePixels((uint)h, (uint)(w * 4), (uint)bgra.Length, bgra);
      frame.Commit();
    }
    enc.Commit();
  }
}
'@
Add-Type -TypeDefinition $code
[Wic]::Write($Out, $Width, $Height, [Wic]::Scene($Width, $Height), $Frames)
"wrote $Out ($((Get-Item $Out).Length) bytes)"
