import type { Adapter, DesignAdapter, TestCase, ValueType, WireValue } from './types.ts';
import { designSteps, type DesignStep } from './design.ts';
import { containsValueType, observedType } from './values.ts';

/** Independently authored portable convenience header; not GCC's private header. */
export const CPP_BITS_HEADER = '#pragma once\n' + ['algorithm','array','bitset','cassert','cctype','climits','cmath','cstddef','cstdint','cstdio','cstdlib','cstring','deque','functional','iomanip','iostream','iterator','limits','list','map','memory','numeric','optional','queue','set','sstream','stack','stdexcept','string','tuple','type_traits','unordered_map','unordered_set','utility','vector'].map(header => `#include <${header}>`).join('\n') + '\n';
function cppType(type: ValueType): string {
  if (typeof type !== 'string') return `std::vector<${cppType('array' in type ? type.array : type.list)}>`;
  if (type === 'bigint') throw new Error('C++ portable function adapters do not support bigint');
  return { int: 'int', int64: 'long long', float: 'double', boolean: 'bool', string: 'std::string', char: 'char', listnode: 'ListNode*', treenode: 'TreeNode*' }[type];
}
const cppString = (value: string) => `ap_runner::input({${[...Buffer.from(value, 'utf8')].join(',')}})`;
function literal(value: WireValue, type: ValueType): string {
  if (typeof type !== 'string') return `${cppType(type)}{${(value as WireValue[]).map(v => literal(v, 'array' in type ? type.array : type.list)).join(',')}}`;
  if (type === 'string') return cppString(value as string);
  if (type === 'char') return `char(${(value as string).charCodeAt(0)})`;
  if (type === 'int64') return `std::stoll("${value}")`;
  if (type === 'listnode') return `ap_runner::list({${((value ?? []) as WireValue[]).join(',')}})`;
  if (type === 'treenode') return `ap_runner::tree({${((value ?? []) as WireValue[]).map(v => v === null ? 'std::nullopt' : `std::optional<int>(${v})`).join(',')}})`;
  return String(value);
}
function encode(expression: string, type: ValueType): string {
  if (typeof type !== 'string') return `ap_runner::array(${expression}, [](const auto& item) { return ${encode('item', 'array' in type ? type.array : type.list)}; })`;
  if (type === 'bigint') throw new Error('C++ portable function adapters do not support bigint');
  return `ap_runner::${{ int: 'integer32', int64: 'integer64', float: 'floating', boolean: 'boolean', string: 'quote', char: 'character', listnode: 'listJSON', treenode: 'treeJSON' }[type]}(${expression})`;
}

export function cppWrapper(adapter: Adapter, cases: TestCase[]): string {
  const branches = cases.map((test, index) => {
    const declarations = adapter.params.map((type, i) => `${cppType(type)} a${i} = ${literal(test.args![i], type)};`).join('\n');
    return `case ${index}: { ${declarations}\n${cppObservation(adapter)} }`;
  }).join('\n');
  return cppProgram([...adapter.params, adapter.returns], branches);
}

function cppObservation(adapter: Adapter): string {
  const call = `Solution().${adapter.method}(${adapter.params.map((_, i) => `a${i}`).join(',')})`;
  const kind = observedType(adapter);
  if (adapter.inPlaceArg === undefined) return `auto result = ${call}; return ${encode('result', kind)};`;
  const span = adapter.inPlaceRange;
  const observed = `a${adapter.inPlaceArg}`;
  if (!span) return `${call}; return ${encode(observed, kind)};`;
  return `${span.end === 'return' ? `auto used = ${call};` : `${call};`} auto result = ap_runner::slice(${observed}, ${span.start ?? 0}, ${span.end === 'return' ? 'used' : span.end}); return ${encode('result', kind)};`;
}

function readCppArgument(type: ValueType): string {
  if (typeof type !== 'string') {
    const element = 'array' in type ? type.array : type.list;
    return `input.collection([&]() { return ${readCppArgument(element)}; })`;
  }
  switch (type) {
    case 'int': return 'input.integer32()';
    case 'int64': return 'input.number<long long, uint64_t>()';
    case 'bigint': throw new Error('C++ portable function adapters do not support bigint');
    case 'float': return 'input.number<double, uint64_t>()';
    case 'boolean': return 'input.flag()';
    case 'string': return 'input.text()';
    case 'char': return 'static_cast<char>(input.byte())';
    case 'listnode': return 'list(input.collection([&]() { return input.integer32(); }))';
    case 'treenode': return 'tree(input.collection([&]() -> std::optional<int> { if (!input.flag()) return std::nullopt; return input.integer32(); }))';
  }
}

export function cppStressWrapper(adapter: Adapter): string {
  const declarations = adapter.params.map((type, i) => `  ${cppType(type)} a${i} = ${readCppArgument(type)};`).join('\n');
  return cppProgram([...adapter.params, adapter.returns], '', `class Input {
  std::ifstream file;
public:
  explicit Input(const std::filesystem::path& path) : file(path, std::ios::binary) {
    file.exceptions(std::ios::failbit | std::ios::badbit);
  }
  unsigned char byte() { return static_cast<unsigned char>(file.get()); }
  bool flag() { return byte() != 0; }
  template<class T, class UInt> T number() {
    static_assert(sizeof(T) == sizeof(UInt));
    UInt bits = 0;
    for (size_t i = 0; i < sizeof(UInt); i++) bits = (bits << 8) | byte();
    T value;
    std::memcpy(&value, &bits, sizeof(T));
    return value;
  }
  int integer32() { return number<int32_t, uint32_t>(); }
  std::string text() {
    std::string value(number<uint32_t, uint32_t>(), '\\0');
    file.read(value.data(), static_cast<std::streamsize>(value.size()));
    return value;
  }
  template<class Read> auto collection(Read read) {
    size_t size = number<uint32_t, uint32_t>();
    std::vector<decltype(read())> values;
    values.reserve(size);
    for (size_t i = 0; i < size; i++) values.push_back(read());
    return values;
  }
};
std::string invoke(const std::filesystem::path& file) {
  Input input(file);
${declarations}
  ${cppObservation(adapter)}
}`);
}
/** Design problems: build the class with new (LeetCode's C++ templates), call its methods in order and encode one value
 * per operation. Arguments are declared as locals first, since templates often take non-const references
 * (vector<int>& nums); the class is qualified so the runner's own helper names can never shadow it. */
export function cppDesignWrapper(adapter: DesignAdapter, cases: TestCase[]): string {
  const branches = cases.map((test, index) => {
    const [constructor, ...calls] = designSteps(adapter, test.args);
    const call = (step: DesignStep, target: string) => {
      const locals = step.args.map((value, i) => `${cppType(step.params[i])} apArg${i} = ${literal(value, step.params[i])}; `).join('');
      return { locals, invocation: `${target}(${step.args.map((_, i) => `apArg${i}`).join(',')})` };
    };
    const lines = calls.map(step => {
      const { locals, invocation } = call(step, `apObject->${step.name}`);
      return step.returns === 'void' ? `{ ${locals}${invocation}; apOut += ",null"; }` : `{ ${locals}auto apValue = ${invocation}; apOut += ","; apOut += ${encode('apValue', step.returns)}; }`;
    });
    const built = call(constructor, `new ::${adapter.className}`);
    return `case ${index}: { ::${adapter.className}* apObject = nullptr; { ${built.locals}apObject = ${built.invocation}; } std::string apOut = "[null";\n${lines.join('\n')}\napOut += "]"; return apOut; }`;
  }).join('\n');
  return cppProgram([...adapter.constructorParams, ...adapter.methods.flatMap(method => [...method.params, method.returns])], branches);
}
function cppProgram(types: Array<ValueType | 'void'>, branches: string, dynamicInvoke?: string): string {
  const list = types.some(t => containsValueType(t, 'listnode'));
  const tree = types.some(t => containsValueType(t, 'treenode'));
  return `#include <bits/stdc++.h>
#include <filesystem>
#include <fstream>
#include <locale>
#ifdef _WIN32
#include <charconv>
#endif
${list ? 'struct ListNode { int val; ListNode* next; ListNode(int v=0,ListNode* n=nullptr):val(v),next(n){} };' : ''}
${tree ? 'struct TreeNode { int val; TreeNode *left,*right; TreeNode(int v=0,TreeNode* l=nullptr,TreeNode* r=nullptr):val(v),left(l),right(r){} };' : ''}
namespace ap_runner {
struct Invalid : std::runtime_error { using std::runtime_error::runtime_error; };
struct Limit : std::runtime_error { Limit():std::runtime_error("Structured result exceeds the task output limit"){} };
std::filesystem::path runnerPath(const char* value) {
#ifdef _WIN32
 const std::string encoded(value);
 if(encoded.size()%2 != 0) throw Invalid("Invalid runner path");
 std::string utf8(encoded.size()/2, '\\0');
 for(size_t i=0; i<utf8.size(); ++i) {
  const char* start=encoded.data()+i*2;
  unsigned byte=0;
  const auto parsed=std::from_chars(start,start+2,byte,16);
  if(parsed.ec != std::errc{} || parsed.ptr != start+2) throw Invalid("Invalid runner path");
  utf8[i]=static_cast<char>(byte);
 }
 return std::filesystem::u8path(utf8);
#else
 return value;
#endif
}
std::string input(std::initializer_list<unsigned char> bytes) { std::string out; for(auto byte:bytes) out.push_back(static_cast<char>(byte)); return out; }
bool utf8(const std::string& value) {
 for(size_t i=0;i<value.size();) { unsigned char c=value[i++]; if(c<128)continue; int count;unsigned int code;
 if(c>=0xC2&&c<=0xDF){count=1;code=c&31;}else if(c>=0xE0&&c<=0xEF){count=2;code=c&15;}else if(c>=0xF0&&c<=0xF4){count=3;code=c&7;}else return false;
 const int width=count;while(count--){if(i>=value.size())return false;unsigned char next=value[i++];if((next&0xC0)!=0x80)return false;code=(code<<6)|(next&63);}
 if((width==2&&code<0x800)||(width==3&&code<0x10000)||(code>=0xD800&&code<=0xDFFF)||code>0x10FFFF)return false;
 }return true;
}
std::string quote(const std::string& value) {
 if(!utf8(value))throw Invalid("Expected valid UTF-8 string output");std::string out="\\\"";const char* hex="0123456789abcdef";
 for(unsigned char c:value){if(c=='"'||c=='\\\\'){out.push_back('\\\\');out.push_back(c);}else if(c<32){out+="\\\\u00";out.push_back(hex[c>>4]);out.push_back(hex[c&15]);}else out.push_back(c);}out.push_back('"');return out;
}
template<class T> long long checkedInteger(T value) {
 static_assert(std::is_integral_v<T> && !std::is_same_v<T,bool>, "Adapter requires an integer return");
 static_assert(sizeof(T)<=sizeof(long long), "Portable adapters require at most 64-bit integers");
 if constexpr(std::is_unsigned_v<T>){if(value>static_cast<unsigned long long>(std::numeric_limits<long long>::max()))throw Invalid("int64 out of range");}
 return static_cast<long long>(value);
}
template<class T> std::string integer32(T value) {long long n=checkedInteger(value);if(n< -2147483648LL||n>2147483647LL)throw Invalid("Expected int32 output");return std::to_string(n);}
template<class T> std::string integer64(T value) {return quote(std::to_string(checkedInteger(value)));}
template<class T> std::string floating(T value) {static_assert(std::is_floating_point_v<T>, "Adapter requires a floating-point return");if(!std::isfinite(value))throw Invalid("Nonfinite output");std::ostringstream stream;stream.imbue(std::locale::classic());stream<<std::setprecision(std::numeric_limits<T>::max_digits10)<<value;return stream.str();}
template<class T> std::string boolean(T value) {static_assert(std::is_same_v<T,bool>, "Adapter requires a boolean return");return value?"true":"false";}
template<class T> std::string character(T value) {static_assert(std::is_same_v<T,char>||std::is_same_v<T,unsigned char>||std::is_same_v<T,signed char>, "Adapter requires a character return");unsigned char byte=static_cast<unsigned char>(value);if(byte>127)throw Invalid("Expected one ASCII character output");return quote(std::string(1,static_cast<char>(byte)));}
template<class T,class Encode> std::string array(const std::vector<T>& values,Encode encode) {std::string out="[";for(size_t i=0;i<values.size();i++){if(i)out+=",";if constexpr(std::is_same_v<T,bool>)out+=encode(static_cast<bool>(values[i]));else out+=encode(values[i]);}return out+"]";}
template<class T,class End> std::vector<T> slice(const std::vector<T>& values,int start,End endValue) {long long end=checkedInteger(endValue);if(start<0||end<start||static_cast<unsigned long long>(end)>values.size())throw Invalid("Invalid in-place effective range");return std::vector<T>(values.begin()+start,values.begin()+static_cast<size_t>(end));}
${list ? `ListNode* list(const std::vector<int>& values) {ListNode* head=nullptr;auto it=values.end();while(it!=values.begin()){--it;head=new ListNode(*it,head);}return head;}
std::string listJSON(ListNode* node) {std::vector<int> values;std::unordered_set<ListNode*> seen;while(node){if(!seen.insert(node).second||seen.size()>10000)throw Invalid("Cyclic/oversized ListNode output unsupported");values.push_back(node->val);node=node->next;}return array(values,[](int value){return integer32(value);});}` : ''}
${tree ? `TreeNode* tree(const std::vector<std::optional<int>>& values) {if(values.empty()||!values[0])return nullptr;TreeNode* root=new TreeNode(*values[0]);std::queue<TreeNode*> queue;queue.push(root);size_t i=1;while(!queue.empty()&&i<values.size()){TreeNode* n=queue.front();queue.pop();if(values[i]){n->left=new TreeNode(*values[i]);queue.push(n->left);}i++;if(i<values.size()){if(values[i]){n->right=new TreeNode(*values[i]);queue.push(n->right);}i++;}}return root;}
std::string treeJSON(TreeNode* node) {std::vector<std::optional<int>> values;if(!node)return "[]";std::queue<TreeNode*> queue;std::unordered_set<TreeNode*> seen;queue.push(node);while(!queue.empty()){TreeNode* n=queue.front();queue.pop();if(!n){values.push_back(std::nullopt);continue;}if(!seen.insert(n).second||seen.size()>10000)throw Invalid("Cyclic/shared/oversized TreeNode output unsupported");values.push_back(n->val);queue.push(n->left);queue.push(n->right);}while(!values.empty()&&!values.back())values.pop_back();return array(values,[](const std::optional<int>& value){return value?integer32(*value):"null";});}` : ''}
}
using namespace std;
#include "solution.cpp"
namespace ap_runner {
${dynamicInvoke ?? `std::string invoke(int index) {switch(index) {${branches}};throw Invalid("Invalid test index");}`}
}
int main(int argc,char** argv) {
 try {if(argc!=4)throw std::runtime_error("Generated wrapper arguments are invalid");std::string output=ap_runner::invoke(${dynamicInvoke ? 'ap_runner::runnerPath(argv[1])' : 'std::stoi(argv[1])'});if(output.size()>std::stoull(argv[3]))throw ap_runner::Limit();std::ofstream file(ap_runner::runnerPath(argv[2]),std::ios::binary);file.exceptions(std::ios::failbit|std::ios::badbit);file.write(output.data(),static_cast<std::streamsize>(output.size()));}
 catch(const ap_runner::Limit& error){std::cerr<<"ALGOPRACTICE_ERROR:output_limit:"<<error.what()<<"\\n";return 1;}
 catch(const ap_runner::Invalid& error){std::cerr<<"ALGOPRACTICE_ERROR:invalid_return:"<<error.what()<<"\\n";return 1;}
 catch(const std::exception& error){std::cerr<<"ALGOPRACTICE_ERROR:runtime_exception:"<<error.what()<<"\\n";return 1;}
 catch(...){std::cerr<<"ALGOPRACTICE_ERROR:runtime_exception:Unknown C++ exception\\n";return 1;}
}
`;
}
