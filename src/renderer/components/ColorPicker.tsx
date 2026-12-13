import React, { useLayoutEffect, useRef } from 'react';
import { NoteColor, NOTE_COLORS } from '../../shared/types';
import { List, Settings, Trash2 } from 'lucide-react';

interface ColorPickerProps {
  currentColor: NoteColor;
  onSelectColor: (color: NoteColor) => void;
  onOpenManager: () => void;
  onOpenSettings: () => void;
  onDeleteNote: () => void;
  onClose: () => void;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  /** Use the dark menu style (dark app theme, or a dark note color). */
  dark?: boolean;
}

const colors = Object.keys(NOTE_COLORS) as NoteColor[];

const ColorPickerComponent: React.FC<ColorPickerProps> = ({
  currentColor,
  onSelectColor,
  onOpenManager,
  onOpenSettings,
  onDeleteNote,
  onClose,
  triggerRef,
  dark = false,
}) => {
  const popoverRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const trigger = triggerRef?.current ?? document.activeElement;
    const popover = popoverRef.current;
    popover?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    popover?.addEventListener('keydown', handleKeyDown);

    return () => {
      popover?.removeEventListener('keydown', handleKeyDown);
      if (
        trigger instanceof HTMLElement &&
        trigger.isConnected &&
        (popover?.contains(document.activeElement) || document.activeElement === document.body)
      ) {
        trigger.focus();
      }
    };
  }, [triggerRef, onClose]);

  return (
    <>
      <div className="color-menu-backdrop app-no-drag" aria-hidden="true" onClick={onClose} />

      <div
        ref={popoverRef}
        className={`color-menu-popover app-no-drag ${dark ? 'dark' : ''}`}
        role="dialog"
        aria-label="Note options"
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (next && next !== triggerRef?.current && !event.currentTarget.contains(next)) {
            onClose();
          }
        }}
      >
        <div className="color-palette-grid" role="group" aria-label="Note colors">
          {colors.map((colorKey) => {
            const def = NOTE_COLORS[colorKey];
            const isSelected = colorKey === currentColor;
            return (
              <button
                key={colorKey}
                type="button"
                className={`color-swatch ${isSelected ? 'active' : ''} ${colorKey === 'white' ? 'color-swatch-light' : ''}`}
                data-color={colorKey}
                aria-label={def.name}
                aria-pressed={isSelected}
                title={def.name}
                onClick={() => {
                  onSelectColor(colorKey);
                  onClose();
                }}
              />
            );
          })}
        </div>

        <div className="color-menu-divider" />

        <button
          type="button"
          className="color-menu-item"
          onClick={() => {
            onOpenManager();
            onClose();
          }}
        >
          <List size={16} aria-hidden="true" />
          <span>Notes list</span>
        </button>

        <button
          type="button"
          className="color-menu-item"
          onClick={() => {
            onOpenSettings();
            onClose();
          }}
        >
          <Settings size={16} aria-hidden="true" />
          <span>Settings</span>
        </button>

        <button
          type="button"
          className="color-menu-item delete-item"
          onClick={() => {
            onDeleteNote();
            onClose();
          }}
        >
          <Trash2 size={16} aria-hidden="true" />
          <span>Move to Trash</span>
        </button>
      </div>
    </>
  );
};

export const ColorPicker = React.memo(ColorPickerComponent);
