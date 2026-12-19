import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '../../lib/utils';

export const selectVariants = cva(
  'w-full cursor-pointer rounded-lg border border-white/[0.1] bg-[#050609] pl-3 pr-2.5 '
    + 'font-mono text-xs text-text-primary outline-none transition-colors '
    + 'hover:border-white/[0.2] focus-visible:border-amber-400/60 focus-visible:ring-2 '
    + 'focus-visible:ring-amber-400/25 '
    + 'aria-[invalid=true]:border-accent-red aria-[invalid=true]:ring-accent-red/20 '
    + 'disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      size: {
        lg: 'h-10 py-2 text-sm',
        md: 'h-9 py-2 text-xs',
        sm: 'h-8 py-1.5 text-[11px]',
      },
    },
    defaultVariants: {
      size: 'md',
    },
  },
);

export interface SelectProps
  extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'>,
    VariantProps<typeof selectVariants> {}

interface ParsedOption {
  value: string;
  label: React.ReactNode;
}

function getNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(getNodeText).join('');
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return getNodeText(node.props.children);
  }
  return '';
}

function collectOptions(children: React.ReactNode, acc: ParsedOption[] = []): ParsedOption[] {
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement<{ value?: string | number | readonly string[]; children?: React.ReactNode }>(child)) {
      return;
    }
    if (child.type === 'option') {
      const rawValue = child.props.value;
      const optionValue = rawValue !== undefined ? String(rawValue) : getNodeText(child.props.children);
      acc.push({
        value: optionValue,
        label: child.props.children,
      });
      return;
    }
    if (child.props.children !== undefined) {
      collectOptions(child.props.children, acc);
    }
  });
  return acc;
}

export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ children, className, defaultValue, disabled, onChange, size, style, value, ...props }, ref) => {
    const options = React.useMemo(() => collectOptions(children), [children]);
    const isControlled = value !== undefined;
    const [uncontrolledValue, setUncontrolledValue] = React.useState<string>(() =>
      defaultValue !== undefined ? String(defaultValue) : (options[0]?.value ?? ''),
    );

    const activeValue = isControlled ? String(value) : uncontrolledValue;
    const matchedOption = options.find((opt) => opt.value === activeValue) ?? null;
    const selectedOption = isControlled ? matchedOption : (matchedOption ?? options[0] ?? null);

    const handleChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
      if (!isControlled) {
        setUncontrolledValue(event.target.value);
      }
      onChange?.(event);
    };

    return (
      <div className="group relative w-full">
        <select
          className="peer absolute inset-0 z-10 h-full w-full cursor-pointer bg-[#0a0b10] text-zinc-100 opacity-0 disabled:cursor-not-allowed"
          defaultValue={isControlled ? undefined : defaultValue}
          disabled={disabled}
          onChange={handleChange}
          ref={ref}
          style={style}
          value={value}
          {...props}
        >
          {children}
        </select>
        <div
          aria-hidden="true"
          className={cn(
            selectVariants({ size }),
            'pointer-events-none flex items-center justify-between gap-2',
            'peer-hover:border-white/[0.2]',
            'peer-focus-visible:border-amber-400/60 peer-focus-visible:ring-2 peer-focus-visible:ring-amber-400/25',
            'peer-aria-[invalid=true]:border-accent-red peer-aria-[invalid=true]:ring-accent-red/20',
            'peer-disabled:cursor-not-allowed peer-disabled:opacity-50',
            className,
          )}
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {selectedOption ? selectedOption.label : ''}
          </span>
          <svg
            aria-hidden="true"
            className="h-3 w-3 shrink-0 text-zinc-500 transition-colors group-hover:text-zinc-300"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="1.6"
            viewBox="0 0 12 12"
          >
            <path d="M2.5 4.5L6 8l3.5-3.5" />
          </svg>
        </div>
      </div>
    );
  },
);

Select.displayName = 'Select';
