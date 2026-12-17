export interface Natural {
  width: number | null;
  height: number | null;
  ratio: number | null;
}

export interface ImageState {
  id: number;
  handle: number;
  width: number;
  height: number;
  natural: Natural | null;
  density: number;
  state: 'unavailable' | 'available' | 'broken';
  url: string;
  source: string | null;
  generation: number;
  pending: boolean;
  clean: boolean;
  autoWidth?: number;
  decodes: { resolve: () => void; reject: (error: unknown) => void }[];
}

export interface AvailableImage {
  handle: number;
  width: number;
  height: number;
  natural: Natural;
  clean: boolean;
}

export interface ImageSource {
  url: string;
  width?: number;
  height?: number;
  density?: number;
}

export interface SourceSize {
  width: number;
  height: number;
  fit: number;
}
