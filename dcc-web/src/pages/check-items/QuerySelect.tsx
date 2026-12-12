import { Check, ChevronDown, Search, X } from 'lucide-react';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { overlayPortalTarget } from '@/components/ui/overlay';

export interface QuerySelectOption {
  value: string;
  label: string;
  group?: string;
  hint?: string;
}

interface QuerySelectProps {
  value?: string | string[];
  options: QuerySelectOption[];
  onChange: (value: string | string[]) => void;
  multiple?: boolean;
  placeholder?: string;
  disabled?: boolean;
  allowClear?: boolean;
  className?: string;
  emptyText?: string;
}

interface PanelPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  openUp: boolean;
}

function normalize(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.filter(Boolean);
  return value ? [value] : [];
}

/**
 * 查询构建器专用的可搜索选择器。
 * 原生 select 无法搜索/展示多选标签；这里保持短列表控件仍使用公共 Select。
 */
export function QuerySelect(props: QuerySelectProps) {
  const multiple = props.multiple === true;
  const selected = normalize(props.value);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const listId = useId();

  const optionByValue = useMemo(
    () => new Map(props.options.map((option) => [option.value, option])),
    [props.options],
  );
  const filtered = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    if (!keyword) return props.options;
    return props.options.filter((option) =>
      `${option.label} ${option.group ?? ''} ${option.hint ?? ''}`.toLocaleLowerCase().includes(keyword),
    );
  }, [props.options, query]);

  const updatePosition = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportMargin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - viewportMargin;
    const spaceAbove = rect.top - viewportMargin;
    const openUp = spaceBelow < 230 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(140, Math.min(340, openUp ? spaceAbove : spaceBelow));
    const width = Math.min(Math.max(rect.width, 300), window.innerWidth - viewportMargin * 2);
    const left = Math.min(Math.max(viewportMargin, rect.left), window.innerWidth - width - viewportMargin);
    setPosition({
      left,
      width,
      maxHeight,
      openUp,
      top: openUp ? rect.top - 6 : rect.bottom + 6,
    });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    inputRef.current?.focus();
    const onReposition = () => updatePosition();
    window.addEventListener('resize', onReposition);
    window.addEventListener('scroll', onReposition, true);
    return () => {
      window.removeEventListener('resize', onReposition);
      window.removeEventListener('scroll', onReposition, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || document.getElementById(listId)?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, listId]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const active = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    active?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  const close = () => {
    setOpen(false);
    setQuery('');
    triggerRef.current?.focus();
  };

  const toggleValue = (value: string) => {
    if (multiple) {
      const next = selected.includes(value)
        ? selected.filter((item) => item !== value)
        : [...selected, value];
      props.onChange(next);
      setQuery('');
      inputRef.current?.focus();
      return;
    }
    props.onChange(value);
    close();
  };

  const removeValue = (value: string) => {
    if (props.disabled) return;
    if (multiple) props.onChange(selected.filter((item) => item !== value));
    else props.onChange('');
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (props.disabled) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setOpen(true);
    }
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((index) => Math.min(filtered.length - 1, index + 1));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const option = filtered[activeIndex];
      if (option && !option.hint?.includes('不可用')) toggleValue(option.value);
      return;
    }
    if (event.key === 'Backspace' && !query && selected.length > 0) {
      removeValue(selected[selected.length - 1]);
    }
  };

  const selectedLabels = selected.map((value) => ({
    value,
    label: optionByValue.get(value)?.label ?? value,
  }));
  const singleLabel = selectedLabels[0]?.label;

  return (
    <div
      ref={rootRef}
      className={`dcc-query-select${props.disabled ? ' is-disabled' : ''}${props.className ? ` ${props.className}` : ''}`}
    >
      <button
        ref={triggerRef}
        type="button"
        className="dcc-query-select-trigger"
        disabled={props.disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((current) => {
          if (current) setQuery('');
          return !current;
        })}
        onKeyDown={onTriggerKeyDown}
        title={singleLabel ?? props.placeholder}
      >
        {multiple ? (
          <span className="dcc-query-select-values">
            {selectedLabels.length === 0 && (
              <span className="dcc-query-select-placeholder">{props.placeholder ?? '请选择'}</span>
            )}
            {selectedLabels.map((item) => (
              <span className="dcc-query-select-tag" key={item.value}>
                <span>{item.label}</span>
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label={`移除 ${item.label}`}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    removeValue(item.value);
                    setOpen(false);
                  }}
                >
                  <X size={11} />
                </span>
              </span>
            ))}
          </span>
        ) : (
          <span className={`dcc-query-select-value${singleLabel ? '' : ' is-placeholder'}`}>
            {singleLabel || props.placeholder || '请选择'}
          </span>
        )}
        <span className="dcc-query-select-icons">
          {props.allowClear && selected.length > 0 && !props.disabled && (
            <span
              role="button"
              tabIndex={-1}
              aria-label="清空选择"
              className="dcc-query-select-clear"
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                props.onChange(multiple ? [] : '');
              }}
            >
              <X size={13} />
            </span>
          )}
          <ChevronDown size={14} />
        </span>
      </button>

      {open && position && createPortal(
        <div
          id={listId}
          className="dcc-query-select-panel"
          style={{
            left: position.left,
            width: position.width,
            ...(position.openUp
              ? { bottom: window.innerHeight - position.top }
              : { top: position.top }),
          }}
          data-theme={document.querySelector('.dcc-federated')?.getAttribute('data-theme') ?? undefined}
        >
          <div className="dcc-query-select-search">
            <Search size={14} />
            <input
              ref={inputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onInputKeyDown}
              placeholder="搜索名称、备注或别名"
              aria-label="搜索可选项"
              aria-controls={listId}
              aria-activedescendant={`${listId}-option-${activeIndex}`}
            />
            {query && (
              <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}>
                <X size={13} />
              </button>
            )}
          </div>
          <div
            ref={listRef}
            className="dcc-query-select-list"
            role="listbox"
            aria-multiselectable={multiple || undefined}
            style={{ maxHeight: position.maxHeight }}
          >
            {filtered.length === 0 && (
              <div className="dcc-query-select-empty">{props.emptyText ?? '没有匹配的可选项'}</div>
            )}
            {filtered.map((option, index) => {
              const checked = selected.includes(option.value);
              return (
                <div
                  id={`${listId}-option-${index}`}
                  key={option.value}
                  data-index={index}
                  role="option"
                  aria-selected={checked}
                  className={`dcc-query-select-option${index === activeIndex ? ' is-active' : ''}${checked ? ' is-selected' : ''}`}
                  onMouseEnter={() => setActiveIndex(index)}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => toggleValue(option.value)}
                  title={option.label}
                >
                  <span className="dcc-query-select-check">{checked && <Check size={13} />}</span>
                  <span className="dcc-query-select-option-body">
                    {option.group && <span className="dcc-query-select-group">{option.group}</span>}
                    <span className="dcc-query-select-option-label">{option.label}</span>
                    {option.hint && <span className="dcc-query-select-hint">{option.hint}</span>}
                  </span>
                </div>
              );
            })}
          </div>
        </div>,
        overlayPortalTarget(),
      )}
    </div>
  );
}
