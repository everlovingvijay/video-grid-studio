import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import { TileBoundary, QualityMode, VideoMetadata } from '../types/video';

export interface FFmpegProgress {
  ratio: number;
  time: number;
}

export type ProgressCallback = (percent: number, message: string) => void;

class FFmpegService {
  private ffmpeg: FFmpeg | null = null;
  private isLoaded = false;
  private isLoading = false;
  private recentLogs: string[] = [];
  private abortController: AbortController | null = null;
  private currentProgressCallback: ProgressCallback | null = null;
  private expectedDurationSeconds: number = 0;

  private handleEncodingProgress(ratio: number, details?: string) {
    if (!this.currentProgressCallback) return;
    const boundedRatio = Math.max(0, Math.min(1, ratio));
    // Map compositing phase to 40% -> 94%
    const mapped = Math.round(40 + boundedRatio * 54);
    const msg = details || `Compositing video frames (${Math.round(boundedRatio * 100)}%)...`;
    this.currentProgressCallback(mapped, msg);
  }

  public isCrossOriginIsolated(): boolean {
    return typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
  }

  public isReady(): boolean {
    return this.isLoaded && this.ffmpeg !== null;
  }

  /**
   * Initializes FFmpeg with local single-threaded or multi-threaded WASM core.
   */
  public async load(onProgress?: (progress: number) => void): Promise<boolean> {
    if (this.isLoaded) return true;
    if (this.isLoading) {
      while (this.isLoading) {
        await new Promise((r) => setTimeout(r, 100));
      }
      return this.isLoaded;
    }

    this.isLoading = true;
    try {
      this.ffmpeg = new FFmpeg();

      this.ffmpeg.on('progress', ({ progress }) => {
        if (progress > 0 && progress <= 1) {
          this.handleEncodingProgress(progress);
        } else if (onProgress) {
          onProgress(Math.min(100, Math.round(progress * 100)));
        }
      });

      this.ffmpeg.on('log', ({ message }) => {
        this.recentLogs.push(message);
        if (this.recentLogs.length > 50) this.recentLogs.shift();

        // Parse encoding progress from ffmpeg log: time=HH:MM:SS.ms and frame=NN
        if (this.currentProgressCallback && message.includes('time=')) {
          const match = message.match(/time=(\d+):(\d+):([0-9.]+)/);
          if (match) {
            const h = parseFloat(match[1]);
            const m = parseFloat(match[2]);
            const s = parseFloat(match[3]);
            const currentSec = h * 3600 + m * 60 + s;
            const speedMatch = message.match(/speed=\s*([0-9.]+x)/);
            const speed = speedMatch ? speedMatch[1] : '';
            const frameMatch = message.match(/frame=\s*(\d+)/);
            const frame = frameMatch ? frameMatch[1] : '';

            if (this.expectedDurationSeconds > 0) {
              const ratio = Math.min(1, currentSec / this.expectedDurationSeconds);
              const speedText = speed ? ` • ${speed}` : '';
              const frameText = frame ? `Frame ${frame}` : `${currentSec.toFixed(1)}s`;
              this.handleEncodingProgress(
                ratio,
                `Compositing: ${frameText} / ${this.expectedDurationSeconds.toFixed(1)}s (${Math.round(ratio * 100)}%${speedText})`
              );
            }
          }
        }

        if (message.includes('Error') || message.includes('failed') || message.includes('Invalid')) {
          console.warn('[FFmpeg Log]', message);
        }
      });

      // Base path for public assets
      const base = (import.meta.env.BASE_URL || './').replace(/\/$/, '');
      const coreDir = `${base}/ffmpeg`;

      const coreURL = await toBlobURL(`${coreDir}/ffmpeg-core.js`, 'text/javascript');
      const wasmURL = await toBlobURL(`${coreDir}/ffmpeg-core.wasm`, 'application/wasm');

      await this.ffmpeg.load({
        coreURL,
        wasmURL,
      });

      this.isLoaded = true;
      return true;
    } catch (err) {
      console.warn('Local FFmpeg WASM load failed, checking fallback:', err);
      // Try CDN fallback if local asset load had an origin or path issue
      try {
        if (!this.ffmpeg) this.ffmpeg = new FFmpeg();
        const cdnBase = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm';
        const coreURL = await toBlobURL(`${cdnBase}/ffmpeg-core.js`, 'text/javascript');
        const wasmURL = await toBlobURL(`${cdnBase}/ffmpeg-core.wasm`, 'application/wasm');
        await this.ffmpeg.load({ coreURL, wasmURL });
        this.isLoaded = true;
        return true;
      } catch (cdnErr) {
        console.error('All FFmpeg loaders failed:', cdnErr);
        this.isLoaded = false;
        return false;
      }
    } finally {
      this.isLoading = false;
    }
  }

  /**
   * Fully terminates the underlying Web Worker and re-instantiates a clean Wasm environment.
   * This clears all memory leaks, static C tables, and heap fragmentation between heavy batches,
   * completely preventing "Assertion failed at libavcodec/avcodec.c" aborts on large grids.
   */
  public async restart(): Promise<boolean> {
    if (this.ffmpeg) {
      try {
        this.ffmpeg.terminate();
      } catch (e) {
        console.warn('Error terminating FFmpeg worker:', e);
      }
      this.ffmpeg = null;
    }
    this.isLoaded = false;
    this.isLoading = false;
    this.recentLogs = [];
    return await this.load();
  }

  /**
   * Pre-loads the source video into virtual filesystem once for the whole splitting session.
   * This avoids re-uploading and allocating large buffers repeatedly across multiple tiles.
   */
  public async prepareSourceVideo(sourceBlob: Blob): Promise<string> {
    if (!this.isLoaded || !this.ffmpeg) {
      throw new Error('FFmpeg is not initialized');
    }
    const inputName = 'shared_source.mp4';
    const inputData = new Uint8Array(await sourceBlob.arrayBuffer());
    await this.ffmpeg.writeFile(inputName, inputData);
    return inputName;
  }

  public async cleanupSourceVideo(inputName: string = 'shared_source.mp4'): Promise<void> {
    if (!this.ffmpeg) return;
    await this.ffmpeg.deleteFile(inputName).catch(() => {});
  }

  /**
   * Extracts master audio track from source video.
   * Audio is preserved ONCE without duplicating in each tile.
   */
  public async extractMasterAudio(
    source: Blob | string,
    onProgress?: ProgressCallback
  ): Promise<{ audioBlob: Blob; filename: string } | null> {
    if (!this.isLoaded || !this.ffmpeg) {
      throw new Error('FFmpeg is not initialized');
    }

    onProgress?.(10, 'Reading source audio stream...');
    const outputName = 'master_audio.aac';
    let inputName = 'audio_source.mp4';
    let needsCleanup = true;

    if (typeof source === 'string') {
      inputName = source;
      needsCleanup = false;
    } else {
      const buffer = new Uint8Array(await source.arrayBuffer());
      await this.ffmpeg.writeFile(inputName, buffer);
    }

    try {
      onProgress?.(30, 'Extracting master audio track...');
      // Extract audio without video (-vn)
      const exitCode = await this.ffmpeg.exec([
        '-i', inputName,
        '-vn',
        '-c:a', 'aac',
        '-b:a', '192k',
        outputName,
      ]);

      if (exitCode !== 0) {
        console.warn('Audio extraction exited with non-zero code, source may be silent');
        if (needsCleanup) await this.ffmpeg.deleteFile(inputName).catch(() => {});
        return null;
      }

      onProgress?.(90, 'Packaging master audio file...');
      const audioData = (await this.ffmpeg.readFile(outputName)) as Uint8Array;
      const audioBlob = new Blob([new Uint8Array(audioData)], { type: 'audio/aac' });

      if (needsCleanup) await this.ffmpeg.deleteFile(inputName).catch(() => {});
      await this.ffmpeg.deleteFile(outputName).catch(() => {});

      return {
        audioBlob,
        filename: outputName,
      };
    } catch (e) {
      console.warn('Source video does not contain audio or extraction failed:', e);
      if (needsCleanup) await this.ffmpeg.deleteFile(inputName).catch(() => {});
      return null;
    }
  }

  /**
   * Spatially crops and exports a single tile from the source video.
   */
  public async splitTile(params: {
    source: Blob | string;
    tile: TileBoundary;
    sourceWidth?: number;
    sourceHeight?: number;
    qualityMode: QualityMode;
    onProgress?: ProgressCallback;
  }): Promise<Blob> {
    if (!this.isLoaded || !this.ffmpeg) {
      throw new Error('FFmpeg is not initialized');
    }

    const { source, tile, sourceWidth, sourceHeight, qualityMode, onProgress } = params;
    let inputName = `split_in_${tile.index}.mp4`;
    let needsCleanup = true;

    if (typeof source === 'string') {
      inputName = source;
      needsCleanup = false;
    } else {
      onProgress?.(10, `Loading frame buffer for Tile R${tile.row + 1}:C${tile.col + 1}...`);
      const inputData = new Uint8Array(await source.arrayBuffer());
      await this.ffmpeg.writeFile(inputName, inputData);
    }

    // Build crop filter. If sourceWidth and sourceHeight are provided,
    // scale to exact source dimensions first to prevent orientation or container size mismatches.
    let filter = '';
    if (sourceWidth && sourceHeight && sourceWidth > 0 && sourceHeight > 0) {
      filter += `scale=${sourceWidth}:${sourceHeight},`;
    }
    filter += `crop=${tile.width}:${tile.height}:${tile.x0}:${tile.y0}`;

    const targetW = Math.ceil(tile.width / 2) * 2;
    const targetH = Math.ceil(tile.height / 2) * 2;
    if (targetW !== tile.width || targetH !== tile.height) {
      filter += `,pad=${targetW}:${targetH}:0:0:color=black`;
    }

    // Encoder settings based on QualityMode
    const encoderArgs: string[] = [];
    if (qualityMode === 'fast') {
      encoderArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26');
    } else if (qualityMode === 'high') {
      encoderArgs.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '18');
    } else {
      // Lossless mode
      encoderArgs.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '0');
    }
    // Limit to single thread for tile cropping to avoid WebAssembly pthread pool race conditions
    // and static context corruption in libavcodec / libx264 across large grid partitions.
    encoderArgs.push('-threads', '1');

    onProgress?.(30, `Encoding ${tile.width}x${tile.height} tile...`);

    const outputName = tile.filename;
    const execArgs = [
      '-i', inputName,
      '-filter:v', filter,
      ...encoderArgs,
      '-an', // No audio in tiles to prevent duplication
      '-dn', // No data streams
      '-sn', // No subtitle streams
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      outputName,
    ];

    const code = await this.ffmpeg.exec(execArgs);
    if (code !== 0) {
      if (needsCleanup) await this.ffmpeg.deleteFile(inputName).catch(() => {});
      const errorMsg = this.recentLogs.slice(-10).join(' ') || `code ${code}`;
      throw new Error(`FFmpeg error cropping tile ${tile.filename}: ${errorMsg}`);
    }

    onProgress?.(90, `Finalizing tile ${tile.filename}...`);
    const tileData = (await this.ffmpeg.readFile(outputName)) as Uint8Array;
    const tileBlob = new Blob([new Uint8Array(tileData)], { type: 'video/mp4' });

    // Cleanup FFmpeg virtual files to prevent memory leak
    if (needsCleanup) await this.ffmpeg.deleteFile(inputName).catch(() => {});
    await this.ffmpeg.deleteFile(outputName).catch(() => {});

    onProgress?.(100, `Tile ${tile.filename} complete`);
    return tileBlob;
  }

  /**
   * Crops a batch of tiles in a single decode pass using a multi-output filter graph.
   * This decodes the source video ONCE for the entire batch rather than N times,
   * yielding up to a 10x-20x speedup and preventing memory accumulation on large grids (up to 100x100 = 10,000 tiles).
   */
  public async splitTileBatch(params: {
    source: Blob | string;
    tiles: TileBoundary[];
    sourceWidth?: number;
    sourceHeight?: number;
    qualityMode: QualityMode;
    onProgress?: (percent: number, msg: string) => void;
  }): Promise<Map<string, Blob>> {
    if (!this.isLoaded || !this.ffmpeg) {
      throw new Error('FFmpeg is not initialized');
    }

    const { source, tiles, sourceWidth, sourceHeight, qualityMode, onProgress } = params;
    if (tiles.length === 0) return new Map();

    let inputName = 'batch_in.mp4';
    let needsCleanup = true;
    if (typeof source === 'string') {
      inputName = source;
      needsCleanup = false;
    } else {
      const inputData = new Uint8Array(await source.arrayBuffer());
      await this.ffmpeg.writeFile(inputName, inputData);
    }

    const totalBatch = tiles.length;
    let filterComplex = '';
    let streamRef = '0:v';

    if (sourceWidth && sourceHeight && sourceWidth > 0 && sourceHeight > 0) {
      filterComplex += `[0:v]scale=${sourceWidth}:${sourceHeight}[scaled];`;
      streamRef = 'scaled';
    }

    const splitLabels = Array.from({ length: totalBatch }, (_, i) => `[v${i}]`).join('');
    filterComplex += `[${streamRef}]split=${totalBatch}${splitLabels};`;

    const encoderArgs: string[] = [];
    if (qualityMode === 'fast') {
      encoderArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26');
    } else if (qualityMode === 'high') {
      encoderArgs.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '18');
    } else {
      encoderArgs.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '0');
    }
    encoderArgs.push('-threads', '1');

    const maps: string[] = [];
    for (let i = 0; i < totalBatch; i++) {
      const t = tiles[i];
      const targetW = Math.ceil(t.width / 2) * 2;
      const targetH = Math.ceil(t.height / 2) * 2;
      let cropFilter = `crop=${t.width}:${t.height}:${t.x0}:${t.y0}`;
      if (targetW !== t.width || targetH !== t.height) {
        cropFilter += `,pad=${targetW}:${targetH}:0:0:color=black`;
      }
      filterComplex += `[v${i}]${cropFilter}[out${i}];`;

      maps.push(
        '-map', `[out${i}]`,
        ...encoderArgs,
        '-an', '-dn', '-sn',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        t.filename
      );
    }
    filterComplex = filterComplex.replace(/;$/, '');

    onProgress?.(30, `Encoding batch of ${totalBatch} tiles (${tiles[0].filename}..${tiles[totalBatch - 1].filename})...`);

    const execArgs = [
      '-i', inputName,
      '-filter_complex', filterComplex,
      ...maps
    ];

    const code = await this.ffmpeg.exec(execArgs);
    if (code !== 0) {
      if (needsCleanup) await this.ffmpeg.deleteFile(inputName).catch(() => {});
      const errorMsg = this.recentLogs.slice(-10).join(' ') || `code ${code}`;
      throw new Error(`FFmpeg error cropping batch: ${errorMsg}`);
    }

    onProgress?.(85, `Finalizing ${totalBatch} tiles...`);
    const results = new Map<string, Blob>();
    for (const t of tiles) {
      const data = (await this.ffmpeg.readFile(t.filename)) as Uint8Array;
      const blob = new Blob([new Uint8Array(data)], { type: 'video/mp4' });
      results.set(t.filename, blob);
      await this.ffmpeg.deleteFile(t.filename).catch(() => {});
    }

    if (needsCleanup) await this.ffmpeg.deleteFile(inputName).catch(() => {});
    onProgress?.(100, `Batch of ${totalBatch} tiles complete`);
    return results;
  }

  /**
   * Reassembles tiles back into a single full-resolution video using FFmpeg filter_complex.
   */
  public async reassembleVideo(params: {
    tiles: { tile: TileBoundary; blob: Blob }[];
    totalWidth: number;
    totalHeight: number;
    rows: number;
    cols: number;
    qualityMode: QualityMode;
    duration?: number;
    masterAudioBlob?: Blob;
    onProgress?: ProgressCallback;
  }): Promise<Blob> {
    if (!this.isLoaded || !this.ffmpeg) {
      throw new Error('FFmpeg is not initialized');
    }

    const { tiles, totalWidth, totalHeight, rows, cols, qualityMode, duration, masterAudioBlob, onProgress } = params;

    this.currentProgressCallback = onProgress || null;
    this.expectedDurationSeconds = duration && duration > 0 ? duration : 10;

    const tileFileNames: string[] = [];
    const outputName = 'reconstructed_video.mp4';

    try {
      onProgress?.(5, 'Preparing tile buffers for reassembly...');

      const inputArgs: string[] = [];

      // Sort tiles by row then col
      const sortedTiles = [...tiles].sort((a, b) => {
        if (a.tile.row !== b.tile.row) return a.tile.row - b.tile.row;
        return a.tile.col - b.tile.col;
      });

      const encoderArgs: string[] = [];
      if (qualityMode === 'fast') {
        encoderArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24');
      } else if (qualityMode === 'high') {
        encoderArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18');
      } else {
        encoderArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '0');
      }

      if (sortedTiles.length > 64) {
        // Hierarchical row-by-row compositing for large grids (>64 tiles, up to 100x100 = 10,000 tiles):
        // Composites each horizontal row strip first, then stacks the row strips vertically.
        // This avoids opening thousands of file handles simultaneously and fits comfortably in 32-bit Wasm heap.
        const rowGroups = new Map<number, { tile: TileBoundary; blob: Blob }[]>();
        for (const item of sortedTiles) {
          if (!rowGroups.has(item.tile.row)) rowGroups.set(item.tile.row, []);
          rowGroups.get(item.tile.row)!.push(item);
        }

        const rowIndices = Array.from(rowGroups.keys()).sort((a, b) => a - b);
        const totalRows = rowIndices.length;
        const rowVideoBlobs: Blob[] = [];

        for (let rIdx = 0; rIdx < totalRows; rIdx++) {
          const rowNum = rowIndices[rIdx];
          const rowTiles = rowGroups.get(rowNum)!.sort((a, b) => a.tile.col - b.tile.col);

          onProgress?.(
            Math.round(10 + (rIdx / totalRows) * 70),
            `Compositing Row ${rIdx + 1}/${totalRows} (${rowTiles.length} tiles)...`
          );

          const rowInputArgs: string[] = [];
          const rowTileNames: string[] = [];
          const rowLayoutPieces: string[] = [];
          const baseX = rowTiles[0].tile.x0;

          for (let c = 0; c < rowTiles.length; c++) {
            const fn = `r_${rIdx}_t_${c}.mp4`;
            rowTileNames.push(fn);
            const data = new Uint8Array(await rowTiles[c].blob.arrayBuffer());
            await this.ffmpeg.writeFile(fn, data);
            rowInputArgs.push('-i', fn);
            rowLayoutPieces.push(`${rowTiles[c].tile.x0 - baseX}_0`);
          }

          const rowInputs = Array.from({ length: rowTiles.length }, (_, i) => `[${i}:v]`).join('');
          const rowLayoutStr = rowLayoutPieces.join('|');
          const rowOutputName = `row_strip_${rIdx}.mp4`;
          const rowFilterComplex = `${rowInputs}xstack=inputs=${rowTiles.length}:layout=${rowLayoutStr}:shortest=1:fill=black,pad=ceil(iw/2)*2:ceil(ih/2)*2:0:0:black[outv]`;

          const rowCode = await this.ffmpeg.exec([
            ...rowInputArgs,
            '-filter_complex', rowFilterComplex,
            '-map', '[outv]',
            '-c:v', 'libx264',
            '-preset', 'ultrafast',
            '-threads', '1',
            '-pix_fmt', 'yuv420p',
            rowOutputName,
          ]);

          if (rowCode !== 0) {
            throw new Error(`Failed compositing row ${rIdx + 1} of ${totalRows}`);
          }

          const rowData = (await this.ffmpeg.readFile(rowOutputName)) as Uint8Array;
          rowVideoBlobs.push(new Blob([new Uint8Array(rowData)], { type: 'video/mp4' }));

          // Free row tile files from Wasm virtual memory immediately
          for (const fn of rowTileNames) {
            await this.ffmpeg.deleteFile(fn).catch(() => {});
          }
          await this.ffmpeg.deleteFile(rowOutputName).catch(() => {});

          // In large grids (up to 100 rows), periodically recycle the Wasm worker every 15 rows
          // to prevent avcodec / libx264 static context corruption and memory fragmentation
          if ((rIdx + 1) % 15 === 0 && rIdx + 1 < totalRows) {
            onProgress?.(
              Math.round(10 + (rIdx / totalRows) * 70),
              `Recycling memory worker (Row ${rIdx + 1}/${totalRows})...`
            );
            await this.restart();
          }
        }

        // Restart worker before final stacking to guarantee maximum linear memory availability
        await this.restart();

        onProgress?.(85, `Stacking ${totalRows} row strips into full ${totalWidth}x${totalHeight} frame...`);

        // Stack the row strips vertically
        const stripNames: string[] = [];
        const vInputArgs: string[] = [];
        const vLayoutPieces: string[] = [];

        for (let r = 0; r < rowVideoBlobs.length; r++) {
          const fn = `v_strip_${r}.mp4`;
          stripNames.push(fn);
          const data = new Uint8Array(await rowVideoBlobs[r].arrayBuffer());
          await this.ffmpeg.writeFile(fn, data);
          vInputArgs.push('-i', fn);
          const rowTiles = rowGroups.get(rowIndices[r])!;
          vLayoutPieces.push(`0_${rowTiles[0].tile.y0}`);
        }

        let hasAudioInput = false;
        if (masterAudioBlob) {
          const audioFn = 'reassemble_audio.aac';
          const audioData = new Uint8Array(await masterAudioBlob.arrayBuffer());
          await this.ffmpeg.writeFile(audioFn, audioData);
          vInputArgs.push('-i', audioFn);
          stripNames.push(audioFn);
          hasAudioInput = true;
        }

        const vInputs = Array.from({ length: rowVideoBlobs.length }, (_, i) => `[${i}:v]`).join('');
        const vLayoutStr = vLayoutPieces.join('|');
        const vFilterComplex = `${vInputs}xstack=inputs=${rowVideoBlobs.length}:layout=${vLayoutStr}:shortest=1:fill=black,pad=ceil(iw/2)*2:ceil(ih/2)*2:0:0:black[outv]`;

        const vExecArgs: string[] = [
          ...vInputArgs,
          '-filter_complex', vFilterComplex,
          '-map', '[outv]',
        ];

        if (hasAudioInput) {
          const audioIndex = rowVideoBlobs.length;
          vExecArgs.push('-map', `${audioIndex}:a?`, '-c:a', 'aac', '-b:a', '192k', '-shortest');
        }

        vExecArgs.push(
          ...encoderArgs,
          '-dn', '-sn',
          '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart',
          outputName
        );

        const vCode = await this.ffmpeg.exec(vExecArgs);
        if (vCode !== 0) {
          const errorMsg = this.recentLogs.slice(-10).join(' ') || `code ${vCode}`;
          throw new Error(`FFmpeg final assembly failed: ${errorMsg}`);
        }

        for (const fn of stripNames) {
          await this.ffmpeg.deleteFile(fn).catch(() => {});
        }
      } else {
        // Direct single-pass xstack for small grids (<=64 tiles)
        for (let i = 0; i < sortedTiles.length; i++) {
          const item = sortedTiles[i];
          const fn = `reassemble_tile_${i}.mp4`;
          tileFileNames.push(fn);
          const data = new Uint8Array(await item.blob.arrayBuffer());
          await this.ffmpeg.writeFile(fn, data);
          inputArgs.push('-i', fn);
        }

        let hasAudioInput = false;
        if (masterAudioBlob) {
          const audioFn = 'reassemble_audio.aac';
          const audioData = new Uint8Array(await masterAudioBlob.arrayBuffer());
          await this.ffmpeg.writeFile(audioFn, audioData);
          inputArgs.push('-i', audioFn);
          tileFileNames.push(audioFn);
          hasAudioInput = true;
        }

        onProgress?.(25, 'Constructing seamless multi-tile compositor filter...');

        const layoutPieces: string[] = [];
        for (let i = 0; i < sortedTiles.length; i++) {
          const t = sortedTiles[i].tile;
          layoutPieces.push(`${t.x0}_${t.y0}`);
        }

        const totalVideoInputs = sortedTiles.length;
        const streamInputs = Array.from({ length: totalVideoInputs }, (_, i) => `[${i}:v]`).join('');
        const layoutStr = layoutPieces.join('|');
        const filterComplex = `${streamInputs}xstack=inputs=${totalVideoInputs}:layout=${layoutStr}:shortest=1:fill=black,pad=ceil(iw/2)*2:ceil(ih/2)*2:0:0:black[outv]`;

        const execArgs: string[] = [
          ...inputArgs,
          '-filter_complex', filterComplex,
          '-map', '[outv]',
        ];

        if (hasAudioInput) {
          const audioIndex = totalVideoInputs;
          execArgs.push('-map', `${audioIndex}:a?`, '-c:a', 'aac', '-b:a', '192k', '-shortest');
        }

        execArgs.push(
          ...encoderArgs,
          '-dn',
          '-sn',
          '-pix_fmt', 'yuv420p',
          '-movflags', '+faststart',
          outputName
        );

        onProgress?.(40, `Compositing ${sortedTiles.length} tiles to ${totalWidth}x${totalHeight}...`);

        const code = await this.ffmpeg.exec(execArgs);
        if (code !== 0) {
          const errorMsg = this.recentLogs.slice(-10).join(' ') || `code ${code}`;
          throw new Error(`FFmpeg reassembly failed: ${errorMsg}`);
        }
      }

      onProgress?.(95, 'Reading merged full-frame video...');
      const resultData = (await this.ffmpeg.readFile(outputName)) as Uint8Array;
      const resultBlob = new Blob([new Uint8Array(resultData)], { type: 'video/mp4' });

      onProgress?.(100, 'Reassembly complete');
      return resultBlob;
    } finally {
      this.currentProgressCallback = null;
      this.expectedDurationSeconds = 0;

      // Cleanup virtual files
      for (const fn of tileFileNames) {
        await this.ffmpeg.deleteFile(fn).catch(() => {});
      }
      await this.ffmpeg.deleteFile(outputName).catch(() => {});
    }
  }
}

export const ffmpegService = new FFmpegService();
