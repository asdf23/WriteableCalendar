const { CodeGenerator, withProjectBuildGradle } = require('expo/config-plugins');

module.exports = function withBooxMaven(config) {
  return withProjectBuildGradle(config, (config) => {
    config.modResults.contents = CodeGenerator.mergeContents({
      tag: 'boox-maven',
      src: config.modResults.contents,
      anchor: /^allprojects \{/m,
      offset: 1,
      comment: '//',
      newSrc: `  repositories {
    maven {
      url 'https://repo.boox.com/repository/maven-public/'
      content {
        includeGroup 'com.onyx.android.sdk'
        includeVersion 'com.tencent', 'mmkv', '1.0.19'
        includeVersion 'com.jakewharton.hugo.fix', 'hugo-annotations', '1.2.3'
      }
    }
  }`,
    }).contents;
    return config;
  });
};
