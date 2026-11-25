export default function BitcoinFeeRateInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <p className="hint" role="status">
        The selected Bitcoin node has no fee estimate. Enter a fee rate and review again.
      </p>
      <label htmlFor="bitcoin-fee-rate">Fee rate (sat/vB)</label>
      <input
        id="bitcoin-fee-rate"
        type="number"
        min="1"
        max="10000"
        step="1"
        inputMode="numeric"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        required
      />
    </>
  );
}
