import { useState } from "react";

import { Input, Select } from "../../ui";

export const COMMON_CURRENCIES = ["USD", "EUR", "GBP", "CAD", "MXN", "JPY", "CHF", "AUD"];
const OTHER = "\u0000other";

/** The common codes, then the policy currency and the current code when they are not among them. */
export function currencyOptions(...extra: string[]): string[] {
  const codes = [...COMMON_CURRENCIES];
  for (const code of extra.map((c) => c.trim().toUpperCase())) if (code && !codes.includes(code)) codes.push(code);
  return codes;
}

export interface CurrencyControlProps {
  id?: string;
  value: string;
  policyCurrency: string;
  /** Marks the select and the box for another code required, as the form's required fields are. */
  required?: boolean;
  onChange: (code: string) => void;
}

/** A select of common ISO codes; "Another code" shows a box for any other 3-letter code, upper-cased as it is typed. */
export function CurrencyControl({ id, value, policyCurrency, required, onChange }: CurrencyControlProps) {
  const [other, setOther] = useState(false);
  const codes = currencyOptions(policyCurrency, other ? "" : value);
  const options = [...codes.map((c) => ({ value: c, label: c })), { value: OTHER, label: "Another code" }];
  return (
    <>
      <Select id={id} required={required} value={other ? OTHER : value} options={options} onChange={(v) => (v === OTHER ? (setOther(true), onChange("")) : (setOther(false), onChange(v)))} />
      {other ? (
        <>
          <Input aria-label="Currency code" required={required} maxLength={3} autoCapitalize="characters" value={value} onChange={(e) => onChange(e.target.value.toUpperCase())} />
          <span className="exp-note">3-letter code, such as USD</span>
        </>
      ) : null}
    </>
  );
}
