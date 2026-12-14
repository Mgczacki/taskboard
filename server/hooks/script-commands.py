"""Read Python syntax without executing the submitted script."""
import ast
import json
import sys

nodes = list(ast.walk(ast.parse(sys.stdin.read())))
modules = {}
functions = {}
commands = []
paths = []
writes = []
for node in nodes:
    # Inspect literal code as well. Never run it or discard other calls for an unknown expression.
    if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load) and node.id in ('eval', 'exec', 'compile', '__import__'):
        commands.append(['unclassified-code'])
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ('eval', 'exec', 'compile'):
        if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
            nodes.extend(ast.walk(ast.parse(node.args[0].value)))
    if isinstance(node, ast.Import):
        for item in node.names:
            modules[item.asname or item.name] = item.name
    if isinstance(node, ast.ImportFrom):
        for item in node.names:
            functions[item.asname or item.name] = (node.module, item.name)
for node in nodes:
    if not isinstance(node, ast.Call):
        continue
    if node.args and (isinstance(node.func, ast.Name) and node.func.id in ('open', 'Path') or isinstance(node.func, ast.Attribute) and node.func.attr in ('open', 'Path', 'remove', 'unlink', 'mkdir', 'rmdir')):
        if isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
            paths.append(node.args[0].value)
            if isinstance(node.func, ast.Name) and node.func.id == 'open' and len(node.args) > 1 and isinstance(node.args[1], ast.Constant) and any(mode in str(node.args[1].value) for mode in ('w', 'a', 'x', '+')):
                writes.append(node.args[0].value)
    if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name):
        module = modules.get(node.func.value.id)
        name = node.func.attr
    elif isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Call):
        call = node.func.value
        if not (isinstance(call.func, ast.Name) and call.func.id == '__import__' and call.args and isinstance(call.args[0], ast.Constant)):
            continue
        module, name = call.args[0].value, node.func.attr
    elif isinstance(node.func, ast.Name):
        module, name = functions.get(node.func.id, (None, None))
    else:
        continue
    if module == 'os' and name == 'kill':
        try:
            pid = str(ast.literal_eval(node.args[0]))
        except Exception:
            pid = '<dynamic>'
        commands.append(['kill', pid])
    if module == 'subprocess' and name in ('run', 'call', 'Popen', 'check_call', 'check_output', 'getoutput', 'getstatusoutput') or module == 'os' and name in ('system', 'popen', 'execv', 'execvp', 'execve', 'execl'):
        try:
            value = ast.literal_eval(node.args[0])
        except (ValueError, TypeError, IndexError):
            value = None
        if isinstance(value, str) or isinstance(value, (list, tuple)) and all(isinstance(arg, str) for arg in value):
            commands.append(value)
        else:
            # Keep other calls and any literal arguments visible to the guard.
            commands.append(['unclassified-code'])
            if node.args and isinstance(node.args[0], (ast.List, ast.Tuple)):
                commands.append([arg.value if isinstance(arg, ast.Constant) and isinstance(arg.value, str)
                                 else '<dynamic>' for arg in node.args[0].elts])
print(json.dumps({'commands': commands, 'paths': paths, 'writes': writes}))
