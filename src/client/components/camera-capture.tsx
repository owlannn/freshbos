/**
 * "Take a photo" for receipts on phones and tablets: opens the rear camera straight away
 * (`capture="environment"`). Renders nothing on devices without a touch screen, where the regular
 * file picker is enough.
 */
import { Camera } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isTouchDevice } from "../lib/pwa";

export function CameraCaptureButton({
  onFile,
  disabled,
  label = "Take a photo",
}: {
  onFile: (file: File) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [touch, setTouch] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => setTouch(isTouchDevice()), []);
  if (!touch) return null;
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture="environment"
        disabled={disabled}
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) onFile(file);
        }}
      />
      <button
        type="button"
        className="btn primary camera-capture"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        <Camera size={18} /> {label}
      </button>
    </>
  );
}
