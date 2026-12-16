#!/usr/bin/env python3
"""Local candidate compile against actual generated Nitro/RN and shared class outputs."""
import os, pathlib, subprocess
P=pathlib.Path
cache=P.home()/'.gradle/caches/modules-2/files-2.1'
def jar(name): return str(next(cache.rglob(name)))
shared=P(os.environ['TELNYX_V2_SHARED_CHECKOUT'])
prototype=P(os.environ['TELNYX_V2_NITRO_CHECKOUT'])
compiler=[jar(x) for x in ['kotlin-compiler-embeddable-1.9.23.jar','kotlin-stdlib-1.9.23.jar','kotlin-reflect-1.6.10.jar','trove4j-1.0.20200330.jar','annotations-13.0.jar']]
classpath=[str(shared/'modules/observability'/module/'build/tmp/kotlin-classes/debug') for module in ['api','core','contract','transport-ws']]+[str(shared/'shared-foundation/build/tmp/kotlin-classes/debug')]
classpath += [str(P('/tmp/rn-v2-kotlin-cp')/x) for x in ['react.jar','fbjni.jar','proguard-annotations.jar']]
classpath += [jar(x) for x in ['kotlin-stdlib-1.9.23.jar','kotlinx-coroutines-core-jvm-1.6.4.jar','kotlinx-serialization-json-jvm-1.6.3.jar','kotlinx-serialization-core-jvm-1.6.3.jar','annotation-jvm-1.9.1.jar']]
classpath += [str(P.home()/'Library/Android/sdk/platforms/android-35/android.jar'), str(prototype/'node_modules/react-native-nitro-modules/android/build/intermediates/compile_library_classes_jar/debug/bundleLibCompileToJarDebug/classes.jar')]
root=P(__file__).resolve().parent.parent
sources=list((root/'android/src/main/java').rglob('*.kt'))+list((root/'nitrogen/generated/android/kotlin').rglob('*.kt'))+list((root/'nitrogen/generated/android').glob('*OnLoad.kt'))
subprocess.run([str(P('/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin/java')),'-cp',':'.join(compiler),'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler','-no-stdlib','-no-reflect','-jvm-target','17','-classpath',':'.join(classpath),'-d','/tmp/rn-v2-kotlin-classes']+[str(x) for x in sources],check=True,timeout=90)
