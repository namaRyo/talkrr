export function protectPin(input, target = globalThis) {
  const clear = () => { input.value = ""; };
  clear();
  input.classList.add("ready");
  target.addEventListener("pagehide", clear);
  target.addEventListener("pageshow", clear);
}
