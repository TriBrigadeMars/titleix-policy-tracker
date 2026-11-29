"use client";

import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DEFAULT_CONTRAST,
  DEFAULT_MENU_OPACITY,
  MAX_CONTRAST,
  MAX_MENU_OPACITY,
  MIN_CONTRAST,
  MIN_MENU_OPACITY,
} from "@/lib/appearance/types";

interface InterfaceSlidersProps {
  contrast: number;
  menuOpacity: number;
  onContrastChange: (value: number) => void;
  onMenuOpacityChange: (value: number) => void;
}

interface SliderRowProps {
  id: string;
  label: string;
  description: string;
  value: number;
  min: number;
  max: number;
  step: number;
  defaultValue: number;
  onChange: (value: number) => void;
  resetLabel: string;
}

function SliderRow({
  id,
  label,
  description,
  value,
  min,
  max,
  step,
  defaultValue,
  onChange,
  resetLabel,
}: SliderRowProps) {
  const isDefault = value === defaultValue;
  const percent = ((value - min) / (max - min)) * 100;

  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-card/60 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="space-y-1">
        <label htmlFor={id} className="text-sm font-medium text-foreground">
          {label}
        </label>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>

      <div className="flex items-center gap-2.5 sm:w-72 sm:justify-end">
        <output
          htmlFor={id}
          className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-semibold tabular-nums text-foreground"
        >
          {value}%
        </output>

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 w-7 p-0 text-xs"
          aria-label={`Decrease ${label}`}
          disabled={value <= min}
          onClick={() => onChange(Math.max(min, value - step))}
        >
          -
        </Button>

        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-valuetext={`${value} percent`}
          onChange={(e) => onChange(Number(e.target.value))}
          style={{
            background: `linear-gradient(to right, hsl(var(--primary)) 0%, hsl(var(--primary)) ${percent}%, hsl(var(--muted)) ${percent}%, hsl(var(--muted)) 100%)`,
          }}
          className="h-2 w-full cursor-pointer appearance-none rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        />

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 w-7 p-0 text-xs"
          aria-label={`Increase ${label}`}
          disabled={value >= max}
          onClick={() => onChange(Math.min(max, value + step))}
        >
          +
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={isDefault}
          onClick={() => onChange(defaultValue)}
          aria-label={resetLabel}
          title={resetLabel}
          className="h-7 w-7 shrink-0"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function InterfaceSliders({
  contrast,
  menuOpacity,
  onContrastChange,
  onMenuOpacityChange,
}: InterfaceSlidersProps) {
  return (
    <div className="space-y-3">
      <SliderRow
        id="appearance-contrast-slider"
        label="Contrast"
        description="Adjust the contrast of text, muted labels, and borders across the interface."
        value={contrast}
        min={MIN_CONTRAST}
        max={MAX_CONTRAST}
        step={5}
        defaultValue={DEFAULT_CONTRAST}
        onChange={onContrastChange}
        resetLabel="Reset contrast to 100%"
      />
      <SliderRow
        id="appearance-menu-opacity-slider"
        label="Menu opacity"
        description="Higher values make menus, popovers, dropdowns, and dialogs more solid."
        value={menuOpacity}
        min={MIN_MENU_OPACITY}
        max={MAX_MENU_OPACITY}
        step={2}
        defaultValue={DEFAULT_MENU_OPACITY}
        onChange={onMenuOpacityChange}
        resetLabel="Reset menu opacity to 90%"
      />
    </div>
  );
}
