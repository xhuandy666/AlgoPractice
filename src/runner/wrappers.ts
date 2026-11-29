import type { Adapter, DesignAdapter, ProblemAdapter, TestCase, ValueType, WireValue } from './types.ts';
import { pythonDiagnosticPrelude } from './diagnostics.ts';
import { designSteps } from './design.ts';

export const PYTHON_NODES = `
class ListNode:
    def __init__(self, val=0, next=None): self.val, self.next = val, next
class TreeNode:
    def __init__(self, val=0, left=None, right=None): self.val, self.left, self.right = val, left, right
`;
/** Everything up to loading the user's code: value codecs, node types and diagnostics. */
function pythonPrelude(adapter: ProblemAdapter, cases?: TestCase[]): string {
  const metadata = Buffer.from(JSON.stringify({ adapter, cases })).toString('base64');
  const source = cases
    ? "_ap_source = pathlib.Path('solution.py')\ncode = compile(_ap_source.read_text(encoding='utf-8'), str(_ap_source), 'exec')"
    : "from importlib.machinery import SourcelessFileLoader as _ap_loader\n_ap_compiled = pathlib.Path(__file__).with_name('solution.pyc')\ncode = _ap_loader('solution', str(_ap_compiled)).get_code('solution')";
  return `${pythonDiagnosticPrelude('solution.py', 4)}
import sys, json, base64, pathlib, math, collections, typing, runpy
${PYTHON_NODES}
meta = json.loads(base64.b64decode('${metadata}'))
def decode(value, kind):
    if isinstance(kind, dict): return [decode(v, next(iter(kind.values()))) for v in value]
    if kind in ('int64', 'bigint'): return int(value)
    if kind == 'listnode':
        head = None
        for v in reversed(value or []): head = ListNode(v, head)
        return head
    if kind == 'treenode':
        if not value or value[0] is None: return None
        root = TreeNode(value[0]); queue = collections.deque([root]); i = 1
        while queue and i < len(value):
            node = queue.popleft()
            for field in ('left', 'right'):
                if i >= len(value): break
                v = value[i]; i += 1
                if v is not None:
                    child = TreeNode(v); setattr(node, field, child); queue.append(child)
        if any(v is not None for v in value[i:]): raise ValueError('Unreachable tree input')
        return root
    return value
def encode(value, kind):
    if isinstance(kind, dict): return [encode(v, next(iter(kind.values()))) for v in value]
    if kind in ('int64', 'bigint'):
        if not isinstance(value, int) or isinstance(value, bool): raise _APInvalidReturnError('Expected integer output')
        return str(value)
    if kind == 'listnode':
        result = []; seen = set()
        while value is not None:
            if id(value) in seen or len(result) >= 10000: raise _APInvalidReturnError('Cyclic/oversized ListNode output unsupported')
            seen.add(id(value)); result.append(value.val); value = value.next
        return result
    if kind == 'treenode':
        if value is None: return []
        result = []; queue = collections.deque([value]); seen = set()
        while queue:
            node = queue.popleft()
            if node is None: result.append(None); continue
            if id(node) in seen or len(seen) >= 10000: raise _APInvalidReturnError('Cyclic/shared/oversized TreeNode output unsupported')
            seen.add(id(node)); result.append(node.val); queue.extend([node.left, node.right])
        while result and result[-1] is None: result.pop()
        return result
    return value
scope = {'ListNode': ListNode, 'TreeNode': TreeNode, **vars(typing)}
${source}
exec(code, scope)
`;
}
/** Encodes the observation (inside the error mapping) and writes it within the output budget. */
const PYTHON_RESULT = `try: encoded = json.dumps(_ap_observe(), ensure_ascii=False, allow_nan=False, separators=(',', ':'))
except (TypeError,ValueError,OverflowError) as error: raise _APInvalidReturnError(str(error)) from error
if len(encoded.encode('utf-8')) > int(sys.argv[3]): raise _APOutputLimitError('Structured result exceeds output limit')
pathlib.Path(sys.argv[2]).write_text(encoded, encoding='utf-8')
`;
export function pythonWrapper(adapter: Adapter, cases: TestCase[]): string {
  return pythonFunctionWrapper(adapter, cases);
}

export function pythonStressWrapper(adapter: Adapter): string {
  return pythonFunctionWrapper(adapter);
}

const PYTHON_DYNAMIC_ARGS = `import struct as _ap_struct
if hasattr(sys, 'set_int_max_str_digits'): sys.set_int_max_str_digits(0)
def _ap_read_arg(file, kind):
    def number(fmt):
        byte_count = _ap_struct.calcsize(fmt)
        return _ap_struct.unpack(fmt, file.read(byte_count))[0]
    if isinstance(kind, dict):
        element_kind = next(iter(kind.values()))
        return [_ap_read_arg(file, element_kind) for _ in range(number('>I'))]
    if kind in ('int', 'int64', 'float', 'boolean', 'char'):
        value = number({'int': '>i', 'int64': '>q', 'float': '>d', 'boolean': '>?', 'char': '>B'}[kind])
        return chr(value) if kind == 'char' else value
    if kind in ('string', 'bigint'):
        value = file.read(number('>I')).decode('utf-8')
        return int(value) if kind == 'bigint' else value
    size = number('>I')
    if kind == 'listnode': return decode([number('>i') for _ in range(size)], kind)
    if kind == 'treenode': return decode([number('>i') if number('>?') else None for _ in range(size)], kind)
    raise ValueError('Unsupported argument type')
with pathlib.Path(sys.argv[1]).open('rb') as _ap_file:
    args = [_ap_read_arg(_ap_file, kind) for kind in adapter['params']]
`;

function pythonFunctionWrapper(adapter: Adapter, cases?: TestCase[]): string {
  const input = cases ? "args = [decode(v, t) for v, t in zip(meta['cases'][int(sys.argv[1])]['args'], adapter['params'])]\n" : PYTHON_DYNAMIC_ARGS;
  const invoke = cases ? "result = getattr(scope['Solution'](), adapter['method'])(*args)" : `solution = scope.get('Solution')
if not callable(solution): raise _APInvalidReturnError('Expected a Solution class')
method = getattr(solution(), adapter['method'], None)
if not callable(method): raise _APInvalidReturnError('Expected a callable Solution.' + adapter['method'])
result = method(*args)`;
  return `${pythonPrelude(adapter, cases)}adapter = meta['adapter']
${input}${invoke}
if 'inPlaceArg' in adapter:
    kind = adapter['params'][adapter['inPlaceArg']]; observed = args[adapter['inPlaceArg']]
    if 'inPlaceRange' in adapter:
        span = adapter['inPlaceRange']; start = span.get('start', 0); end = result if span['end'] == 'return' else span['end']
        if not isinstance(end, int) or isinstance(end, bool) or end < start or end > len(observed): raise _APInvalidReturnError('Invalid in-place effective range')
        observed = observed[start:end]
    result = observed
else: kind = adapter['returns']
_ap_observe = lambda: encode(result, kind)
${PYTHON_RESULT}`;
}
/** Design problems: construct the class with the first operation's arguments, then call each method in order and
 * encode each return before the next call can mutate it (None for the constructor and void methods). */
export function pythonDesignWrapper(adapter: DesignAdapter, cases: TestCase[]): string {
  return `${pythonPrelude(adapter, cases)}adapter = meta['adapter']; operations, arguments = meta['cases'][int(sys.argv[1])]['args']
methods = {method['name']: method for method in adapter['methods']}
instance = scope[adapter['className']](*[decode(v, t) for v, t in zip(arguments[0], adapter['constructorParams'])])
returned = [None]
for name, values in zip(operations[1:], arguments[1:]):
    method = methods[name]
    value = getattr(instance, name)(*[decode(v, t) for v, t in zip(values, method['params'])])
    try: returned.append(None if method['returns'] == 'void' else encode(value, method['returns']))
    except (TypeError,ValueError,OverflowError) as error: raise _APInvalidReturnError(str(error)) from error
_ap_observe = lambda: returned
${PYTHON_RESULT}`;
}
function javaType(type: ValueType, boxed = false): string {
  if (typeof type !== 'string') return 'array' in type ? `${javaType(type.array)}[]` : `java.util.List<${javaType(type.list, true)}>`;
  const types = { int: boxed ? 'Integer' : 'int', int64: boxed ? 'Long' : 'long', bigint: 'java.math.BigInteger', float: boxed ? 'Double' : 'double', boolean: boxed ? 'Boolean' : 'boolean', string: 'String', char: boxed ? 'Character' : 'char', listnode: 'ListNode', treenode: 'TreeNode' };
  return types[type];
}
function javaString(value: string): string { return `new String(java.util.Base64.getDecoder().decode("${Buffer.from(value).toString('base64')}"), java.nio.charset.StandardCharsets.UTF_8)`; }
function javaErasedType(type:ValueType):string {return typeof type==='string'?javaType(type):'array' in type?`${javaErasedType(type.array)}[]`:'java.util.List';}
function literal(value: WireValue, type: ValueType): string {
  if (typeof type !== 'string') {
    const inner = 'array' in type ? type.array : type.list;
    const values = (value as WireValue[]).map(v => literal(v, inner)).join(',');
    return 'array' in type ? `new ${javaErasedType(type)}{${values}}` : `new java.util.ArrayList<${javaType(inner, true)}>(java.util.Arrays.<${javaType(inner,true)}>asList(${values}))`;
  }
  if (type === 'string') return javaString(value as string);
  if (type === 'char') return `(char)${(value as string).charCodeAt(0)}`;
  if (type === 'int64') return `Long.parseLong("${value}")`;
  if (type === 'bigint') return `new java.math.BigInteger("${value}")`;
  if (type === 'float') return `Double.parseDouble("${value}")`;
  if (type === 'listnode') return `list(new int[]{${((value ?? []) as WireValue[]).join(',')}})`;
  if (type === 'treenode') return `tree(new Integer[]{${((value ?? []) as WireValue[]).map(v => v === null ? 'null' : v).join(',')}})`;
  return String(value);
}

export function javaWrapper(adapter: Adapter, cases: TestCase[]): string {
  const branches = cases.map((test, index) => {
    const declarations = adapter.params.map((type, i) => `${javaType(type)} a${i} = ${literal(test.args![i], type)};`).join('\n');
    return `case ${index}: { ${declarations}\n${javaObservation(adapter)} }`;
  }).join('\n');
  return javaMain(`  @SuppressWarnings({"unchecked","rawtypes"}) static Object invoke(int index) throws Exception { switch(index) { ${branches} default: throw new IllegalArgumentException("Invalid test index"); } }\n`, javaFunctionOutput(adapter));
}

function javaObservation(adapter: Adapter): string {
  const call = `new Solution().${adapter.method}(${adapter.params.map((_, i) => `a${i}`).join(',')})`;
  if (adapter.inPlaceArg === undefined) return `return ${call};`;
  const span = adapter.inPlaceRange;
  const observed = `a${adapter.inPlaceArg}`;
  if (!span) return `${call}; return ${observed};`;
  return `${span.end === 'return' ? `int used=${call};` : `${call};`} return slice(${observed},${span.start ?? 0},${span.end === 'return' ? 'used' : span.end});`;
}

function javaFunctionOutput(adapter: Adapter): string {
  const observed = adapter.inPlaceArg === undefined ? adapter.returns : adapter.params[adapter.inPlaceArg];
  return observed === 'listnode' || observed === 'treenode' ? 'result==null ? "[]" : json(result)' : 'json(result)';
}

export function javaStressWrapper(adapter: Adapter): string {
  const readers: string[] = [];
  function read(type: ValueType): string {
    if (typeof type === 'string') return {
      int: 'input.readInt()', int64: 'input.readLong()', bigint: 'new java.math.BigInteger(text(input))',
      float: 'input.readDouble()', boolean: 'input.readBoolean()', string: 'text(input)', char: '(char)input.readUnsignedByte()',
      listnode: 'readList(input)', treenode: 'readTree(input)',
    }[type];
    const array = 'array' in type;
    const element = array ? type.array : type.list;
    const item = read(element);
    const name = `readCollection${readers.length}`;
    const result = javaType(type);
    const allocate = array
      ? `(${result})java.lang.reflect.Array.newInstance(${javaErasedType(element)}.class, size)`
      : 'new ArrayList<>(size)';
    const append = array ? `values[i] = ${item};` : `values.add(${item});`;
    readers.push(`  @SuppressWarnings({"unchecked","rawtypes"}) static ${result} ${name}(java.io.DataInputStream input) throws Exception {
    int size = input.readInt();
    ${result} values = ${allocate};
    for (int i = 0; i < size; i++) ${append}
    return values;
  }\n`);
    return `${name}(input)`;
  }
  const declarations = adapter.params.map((type, i) => `      ${javaType(type)} a${i} = ${read(type)};`).join('\n');
  return javaMain(`  static String text(java.io.DataInputStream input) throws Exception {
    byte[] bytes = new byte[input.readInt()];
    input.readFully(bytes);
    return new String(bytes, StandardCharsets.UTF_8);
  }
  static ListNode readList(java.io.DataInputStream input) throws Exception {
    int[] values = new int[input.readInt()];
    for (int i = 0; i < values.length; i++) values[i] = input.readInt();
    return list(values);
  }
  static TreeNode readTree(java.io.DataInputStream input) throws Exception {
    Integer[] values = new Integer[input.readInt()];
    for (int i = 0; i < values.length; i++) if (input.readBoolean()) values[i] = input.readInt();
    return tree(values);
  }
${readers.join('')}  static Object invoke(String file) throws Exception {
    try (var input = new java.io.DataInputStream(new java.io.BufferedInputStream(Files.newInputStream(Path.of(file))))) {
${declarations}
      ${javaObservation(adapter)}
    }
  }
`, javaFunctionOutput(adapter), 'args[0]');
}
/** The Main class shared by function and design drivers: value helpers, JSON encoding and the result-file protocol. */
function javaMain(invoke: string, output: string, input = 'Integer.parseInt(args[0])'): string {
  return `import java.util.*;
import java.nio.file.*;
import java.nio.charset.StandardCharsets;
public class Main {
  static class InvalidReturnException extends RuntimeException { InvalidReturnException(String message){super(message);} }
  static class RunnerOutputLimitException extends RuntimeException { RunnerOutputLimitException(String message){super(message);} }
${invoke}  static Object slice(Object value,int start,int end){
    boolean array=value.getClass().isArray();int size=array?java.lang.reflect.Array.getLength(value):((List<?>)value).size();
    if(start<0||end<start||end>size)throw new InvalidReturnException("Invalid in-place effective range");
    if(!array)return new ArrayList<>(((List<?>)value).subList(start,end));
    Object out=java.lang.reflect.Array.newInstance(value.getClass().getComponentType(),end-start);System.arraycopy(value,start,out,0,end-start);return out;
  }
  static ListNode list(int[] values) { ListNode head = null; for(int i=values.length-1;i>=0;i--) head = new ListNode(values[i],head); return head; }
  static TreeNode tree(Integer[] values) {
    if(values.length==0 || values[0]==null) return null;
    TreeNode root=new TreeNode(values[0]); ArrayDeque<TreeNode> q=new ArrayDeque<>(); q.add(root); int i=1;
    while(!q.isEmpty() && i<values.length) { TreeNode n=q.remove(); if(values[i]!=null) {n.left=new TreeNode(values[i]);q.add(n.left);} i++; if(i<values.length) {if(values[i]!=null){n.right=new TreeNode(values[i]);q.add(n.right);}i++;} }
    for(;i<values.length;i++) if(values[i]!=null) throw new IllegalArgumentException("Unreachable tree input");
    return root;
  }
  static String quote(String s) {
    StringBuilder b=new StringBuilder("\\\"");
    for(char c:s.toCharArray()) { switch(c) { case '"': b.append("\\\\\\\""); break; case '\\\\': b.append("\\\\\\\\"); break; case '\\n': b.append("\\\\n"); break; case '\\r': b.append("\\\\r"); break; case '\\t': b.append("\\\\t"); break; default: if(c<32) b.append(String.format("\\\\u%04x",(int)c)); else b.append(c); } }
    return b.append('"').toString();
  }
  static String json(Object v) {
    if(v==null) return "null";
    if(v instanceof String || v instanceof Character || v instanceof Long || v instanceof java.math.BigInteger) return quote(v.toString());
    if(v instanceof Double && !Double.isFinite((Double)v)) throw new InvalidReturnException("Nonfinite output");
    if(v instanceof Float && !Float.isFinite((Float)v)) throw new InvalidReturnException("Nonfinite output");
    if(v instanceof Number || v instanceof Boolean) return v.toString();
    if(v instanceof ListNode) { ArrayList<Integer> a=new ArrayList<>(); Set<ListNode> seen=Collections.newSetFromMap(new IdentityHashMap<>()); ListNode n=(ListNode)v; while(n!=null) {if(!seen.add(n)||seen.size()>10000) throw new InvalidReturnException("Cyclic/oversized ListNode output unsupported");a.add(n.val);n=n.next;} return json(a); }
    if(v instanceof TreeNode) { ArrayList<Integer> a=new ArrayList<>(); LinkedList<TreeNode> q=new LinkedList<>(); Set<TreeNode> seen=Collections.newSetFromMap(new IdentityHashMap<>());q.add((TreeNode)v);while(!q.isEmpty()){TreeNode n=q.remove();if(n==null){a.add(null);continue;}if(!seen.add(n)||seen.size()>10000)throw new InvalidReturnException("Cyclic/shared/oversized TreeNode output unsupported");a.add(n.val);q.add(n.left);q.add(n.right);}while(!a.isEmpty()&&a.get(a.size()-1)==null)a.remove(a.size()-1);return json(a); }
    ArrayList<String> parts=new ArrayList<>();
    if(v.getClass().isArray()) {for(int i=0;i<java.lang.reflect.Array.getLength(v);i++)parts.add(json(java.lang.reflect.Array.get(v,i)));}
    else if(v instanceof Iterable<?>) {for(Object item:(Iterable<?>)v)parts.add(json(item));}
    else throw new InvalidReturnException("Unsupported output type");
    return "["+String.join(",",parts)+"]";
  }
  public static void main(String[] args) throws Exception {
    Object result=invoke(${input});
    String output=${output};
    byte[] data=output.getBytes(StandardCharsets.UTF_8);
    if(data.length>Integer.parseInt(args[2]))throw new RunnerOutputLimitException("Structured result exceeds output limit");
    Files.write(Path.of(args[1]),data);
  }
}
`;
}
/** Design problems: each case builds the class, then encodes each method's return immediately so later calls cannot
 * mutate an earlier result. Calls are split into helper methods
 * so long cases stay far below the JVM's 64 KB limit per method. */
export function javaDesignWrapper(adapter: DesignAdapter, cases: TestCase[]): string {
  const chunks: string[] = [];
  const branches = cases.map((test, index) => {
    const [constructor, ...calls] = designSteps(adapter, test.args), parts: string[] = [];
    for (let start = 0; start < calls.length; start += 100) {
      const name = `case${index}Part${parts.length}`; parts.push(name);
      chunks.push(`  static void ${name}(${adapter.className} apObject, ArrayList<String> apOut) throws Exception {\n${calls.slice(start, start + 100).map(step => {
        const call = `apObject.${step.name}(${step.args.map((value, i) => literal(value, step.params[i])).join(',')})`;
        return step.returns === 'void' ? `    ${call}; apOut.add("null");` : `    apOut.add(json(${call}));`;
      }).join('\n')}\n  }\n`);
    }
    return `case ${index}: { ArrayList<String> apOut = new ArrayList<>(); ${adapter.className} apObject = new ${adapter.className}(${constructor.args.map((value, i) => literal(value, constructor.params[i])).join(',')}); apOut.add("null");\n${parts.map(name => `${name}(apObject, apOut);`).join('\n')}\nreturn "[" + String.join(",", apOut) + "]"; }`;
  }).join('\n');
  return javaMain(`${chunks.join('')}  static Object invoke(int index) throws Exception { switch(index) { ${branches} default: throw new IllegalArgumentException("Invalid test index"); } }\n`, '(String)result');
}
export const JAVA_NODES = `class ListNode { int val; ListNode next; ListNode(){} ListNode(int v){val=v;} ListNode(int v,ListNode n){val=v;next=n;} }
class TreeNode { int val; TreeNode left,right; TreeNode(){} TreeNode(int v){val=v;} TreeNode(int v,TreeNode l,TreeNode r){val=v;left=l;right=r;} }
`;
