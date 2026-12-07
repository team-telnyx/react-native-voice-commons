module.exports = {
  dependency: {
    platforms: {
      ios: { podspecPath: __dirname + '/TelnyxCallReportV2RN.podspec' },
      android: {
        sourceDir: 'android',
        packageImportPath: 'import com.telnyx.callreportv2.rn.TelnyxCallReportV2Package;',
        packageInstance: 'new TelnyxCallReportV2Package()',
      },
    },
  },
};
