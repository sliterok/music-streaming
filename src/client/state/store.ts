import { useEffect, useReducer, useRef } from "preact/hooks";

type Listener = () => void;

/** A minimal observable store: components subscribe to slices through `useSelector`. */
export class Store<T extends object> {
	private state: T;
	private readonly listeners = new Set<Listener>();

	constructor(initial: T) {
		this.state = initial;
	}

	get(): T {
		return this.state;
	}

	set(patch: Partial<T> | ((state: T) => Partial<T>)) {
		const next = typeof patch === "function" ? patch(this.state) : patch;
		let changed = false;
		for (const key of Object.keys(next) as Array<keyof T>) {
			if (!Object.is(this.state[key], next[key])) {
				changed = true;
				break;
			}
		}
		if (!changed) return;
		this.state = { ...this.state, ...next };
		for (const listener of this.listeners) listener();
	}

	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
}

export function shallowEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (const key of keysA) {
		if (!Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
	}
	return true;
}

/** Subscribes a component to a derived slice; re-renders only when the slice changes (shallowly). */
export function useSelector<T extends object, S>(store: Store<T>, selector: (state: T) => S): S {
	const [, forceRender] = useReducer((n: number) => n + 1, 0);
	const selectorRef = useRef(selector);
	selectorRef.current = selector;
	const selected = selector(store.get());
	const selectedRef = useRef(selected);
	selectedRef.current = selected;

	useEffect(() => {
		const check = () => {
			const next = selectorRef.current(store.get());
			if (!shallowEqual(next, selectedRef.current)) {
				selectedRef.current = next;
				forceRender(0);
			}
		};
		const unsubscribe = store.subscribe(check);
		// Catch updates that landed between render and subscription.
		check();
		return unsubscribe;
	}, [store]);

	return selected;
}
