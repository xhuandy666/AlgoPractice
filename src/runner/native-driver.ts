import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { cppDesignWrapper, cppStressWrapper, cppWrapper, CPP_BITS_HEADER } from './cpp-wrapper.ts';
import { goDesignWrapper, goFunctionSource, goNodes, goStressWrapper, goWrapper } from './go-wrapper.ts';
import { isDesignAdapter } from './design.ts';
import type { RunRequest, TestCase } from './types.ts';

// Windows narrows C++ main() argv to the active code page. Keep runner-owned paths lossless.
export function nativeFunctionPath(language: RunRequest['language'], file: string): string {
  return language === 'cpp' && process.platform === 'win32' ? Buffer.from(file, 'utf8').toString('hex') : file;
}

export interface NativeSources { binary: string; compileArgs: string[]; }
export async function nativeSources(directory: string, request: RunRequest, cases: TestCase[] | 'dynamic'): Promise<NativeSources> {
  const binary = path.join(directory, process.platform === 'win32' ? 'program.exe' : 'program');
  if (request.language === 'go') {
    if (request.mode === 'acm') {
      await writeFile(path.join(directory, 'main.go'), request.code);
      return { binary, compileArgs: ['-o', binary, 'main.go'] };
    }
    const { adapter } = request;
    if (!adapter) throw new Error('Go function adapter is required');
    let wrapper: string;
    if (cases === 'dynamic') {
      if (isDesignAdapter(adapter)) throw new Error('Dynamic Go input requires an ordinary function adapter');
      wrapper = goStressWrapper(adapter);
    } else {
      wrapper = isDesignAdapter(adapter) ? goDesignWrapper(adapter, cases) : goWrapper(adapter, cases);
    }
    await writeFile(path.join(directory, 'solution.go'), goFunctionSource(request.code));
    await writeFile(path.join(directory, 'nodes.go'), goNodes(adapter));
    await writeFile(path.join(directory, 'runner.go'), wrapper);
    return { binary, compileArgs: ['-o', binary, 'solution.go', 'nodes.go', 'runner.go'] };
  }
  if (request.language !== 'cpp') throw new Error('Native driver requires Go or C++');
  const include = path.join(directory, 'compat');
  await mkdir(path.join(include, 'bits'), { recursive: true });
  await writeFile(path.join(include, 'bits', 'stdc++.h'), CPP_BITS_HEADER);
  const file = request.mode === 'acm' ? 'main.cpp' : 'runner.cpp';
  let source = request.code;
  if (request.mode === 'function') {
    const { adapter } = request;
    if (!adapter) throw new Error('C++ function adapter is required');
    if (cases === 'dynamic') {
      if (isDesignAdapter(adapter)) throw new Error('Dynamic C++ input requires an ordinary function adapter');
      source = cppStressWrapper(adapter);
    } else {
      source = isDesignAdapter(adapter) ? cppDesignWrapper(adapter, cases) : cppWrapper(adapter, cases);
    }
    await writeFile(path.join(directory, 'solution.cpp'), request.code);
  }
  await writeFile(path.join(directory, file), source);
  return { binary, compileArgs: ['-I', include, file, '-o', binary] };
}
