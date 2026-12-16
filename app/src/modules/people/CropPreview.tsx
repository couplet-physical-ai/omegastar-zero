import { useEffect, useMemo, useState } from "react";

import { Button, Field, Input } from "../../ui";
import { squareCrop } from "./crop";

/** The photo control of Edit profile: a file input and a square crop. The label, hint and error come from the form field around it. */
export function CropPreview({ id, onCrop, invalid, describedBy }: { id: string; onCrop: (image: Blob) => void; invalid?: boolean; describedBy?: string }) {
  const [selection, setSelection] = useState<{ file: File; url: string } | null>(null);
  const previewUrl = selection?.url ?? null;
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!selection) return;
    const image = new Image();
    const onLoad = () => setDimensions({ width: image.naturalWidth, height: image.naturalHeight });
    const onError = () => setError("This image could not be opened. Choose another file.");
    image.addEventListener("load", onLoad, { once: true });
    image.addEventListener("error", onError, { once: true });
    image.src = selection.url;
    return () => {
      image.removeEventListener("load", onLoad);
      image.removeEventListener("error", onError);
      URL.revokeObjectURL(selection.url);
    };
  }, [selection]);

  const crop = useMemo(
    () => dimensions ? squareCrop(dimensions.width, dimensions.height, zoom, offsetX, offsetY) : null,
    [dimensions, zoom, offsetX, offsetY],
  );

  const select = async () => {
    if (!selection || !crop) return;
    setError(null);
    try {
      const image = await createImageBitmap(selection.file);
      const canvas = document.createElement("canvas");
      canvas.width = 512;
      canvas.height = 512;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("The image editor is unavailable in this browser.");
      context.drawImage(image, crop.x, crop.y, crop.size, crop.size, 0, 0, 512, 512);
      image.close();
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((value) => value ? resolve(value) : reject(new Error("The cropped image could not be created.")), "image/jpeg", 0.9);
      });
      onCrop(blob);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The image could not be cropped.");
    }
  };

  const chooseFile = (next: File | undefined) => {
    if (!next) return;
    if (!next.type.startsWith("image/")) {
      setError("Choose an image file.");
      return;
    }
    setError(null);
    setZoom(1);
    setOffsetX(0);
    setOffsetY(0);
    setDimensions(null);
    setSelection({ file: next, url: URL.createObjectURL(next) });
  };

  return (
    <section className="people-crop-editor" aria-label="Profile photo">
      <Input id={id} type="file" name="photo" accept="image/*" aria-invalid={invalid ? true : undefined} aria-describedby={describedBy} onChange={(event) => chooseFile(event.currentTarget.files?.[0])} />
      {previewUrl && dimensions && crop ? (
        <div className="people-crop-workspace">
          <div className="people-crop-frame" role="img" aria-label="Square crop preview">
            <img
              src={previewUrl}
              alt=""
              style={{
                width: `${dimensions.width / crop.size * 100}%`,
                height: `${dimensions.height / crop.size * 100}%`,
                left: `${-crop.x / crop.size * 100}%`,
                top: `${-crop.y / crop.size * 100}%`,
              }}
            />
          </div>
          <div className="people-crop-controls">
            <Field label="Zoom"><Input className="people-range" type="range" min="1" max="3" step="0.05" value={zoom} onChange={(event) => setZoom(Number(event.target.value))} /></Field>
            <Field label="Horizontal position"><Input className="people-range" type="range" min="-1" max="1" step="0.02" value={offsetX} onChange={(event) => setOffsetX(Number(event.target.value))} /></Field>
            <Field label="Vertical position"><Input className="people-range" type="range" min="-1" max="1" step="0.02" value={offsetY} onChange={(event) => setOffsetY(Number(event.target.value))} /></Field>
            <Button className="people-button people-button--secondary" type="button" onClick={() => void select()}>Use this crop</Button>
          </div>
        </div>
      ) : null}
      {error ? <p className="people-inline-error" role="alert">{error}</p> : null}
    </section>
  );
}
