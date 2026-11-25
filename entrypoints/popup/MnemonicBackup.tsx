export function mnemonicBackupPositions(mnemonic: string) {
  return [3, 12, mnemonic.trim().split(/\s+/).length];
}

export function mnemonicBackupMatches(mnemonic: string, answers: string[]) {
  const words = mnemonic.trim().toLowerCase().split(/\s+/);
  return (
    words.length >= 12 &&
    answers.length === 3 &&
    mnemonicBackupPositions(mnemonic).every(
      (position, index) => answers[index].trim().toLowerCase() === words[position - 1],
    )
  );
}

export function MnemonicWords({ mnemonic, label }: { mnemonic: string; label: string }) {
  return (
    <div className="seed-reveal-words" aria-label={label}>
      {mnemonic
        .trim()
        .split(/\s+/)
        .map((word, index) => (
          <span key={index} className="seed-word">
            <span className="seed-word-index">{index + 1}</span>
            <span>{word}</span>
          </span>
        ))}
    </div>
  );
}

export function MnemonicConfirmation({
  mnemonic,
  prefix,
  answers,
  onChange,
}: {
  mnemonic: string;
  prefix: string;
  answers: string[];
  onChange: (answers: string[]) => void;
}) {
  return (
    <div className="mnemonic-confirmation">
      {mnemonicBackupPositions(mnemonic).map((position, index) => (
        <div key={position}>
          <label htmlFor={`${prefix}-backup-word-${position}`}>Word {position}</label>
          <input
            id={`${prefix}-backup-word-${position}`}
            value={answers[index]}
            required
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(event) =>
              onChange(
                answers.map((answer, item) => (item === index ? event.target.value : answer)),
              )
            }
          />
        </div>
      ))}
    </div>
  );
}
