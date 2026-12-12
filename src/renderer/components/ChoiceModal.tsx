import React, { useId, useLayoutEffect, useRef } from 'react';

export interface ModalChoice<T extends string> {
  value: T;
  label: string;
  /** One-line explanation shown under the title. */
  hint?: string;
  variant?: 'primary' | 'danger';
}

interface ChoiceModalProps<T extends string> {
  isOpen: boolean;
  title: string;
  description: React.ReactNode;
  choices: ModalChoice<T>[];
  busy?: boolean;
  error?: string | null;
  onChoose: (value: T) => void;
  onCancel: () => void;
}

/** A modal with several labelled choices plus Cancel. Shares the DeleteModal look. */
export function ChoiceModal<T extends string>({
  isOpen,
  title,
  description,
  choices,
  busy = false,
  error,
  onChoose,
  onCancel,
}: ChoiceModalProps<T>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!isOpen || !dialog) return;
    dialog.showModal();
    cancelRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  return (
    <dialog
      ref={dialogRef}
      className="modal-dialog app-no-drag"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <div className="modal-title" id={titleId}>
        {title}
      </div>
      <div className="modal-body" id={descriptionId}>
        {description}
      </div>
      {choices.some((choice) => choice.hint) && (
        <ul className="modal-choice-hints">
          {choices
            .filter((choice) => choice.hint)
            .map((choice) => (
              <li key={choice.value}>
                <strong>{choice.label}:</strong> {choice.hint}
              </li>
            ))}
        </ul>
      )}
      {error && (
        <div className="modal-body modal-error" role="alert">
          {error}
        </div>
      )}
      <div className="modal-actions">
        {choices.map((choice) => (
          <button
            key={choice.value}
            type="button"
            className={`modal-btn ${choice.variant ?? ''}`}
            aria-disabled={busy}
            onClick={() => {
              if (!busy) onChoose(choice.value);
            }}
          >
            {choice.label}
          </button>
        ))}
        <button
          type="button"
          ref={cancelRef}
          className="modal-btn"
          aria-disabled={busy}
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          Cancel
        </button>
      </div>
    </dialog>
  );
}
