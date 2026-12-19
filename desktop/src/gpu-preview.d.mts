export function releaseGpuPreview(): void;
export function renderGpuPreview(canvas: HTMLCanvasElement, task: {
  action: string;
  config: {width: number; height: number};
  mode: string;
  [key: string]: unknown;
}): boolean;
