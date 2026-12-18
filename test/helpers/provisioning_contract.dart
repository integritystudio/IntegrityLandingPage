/// The provisioning receiver's answers, as the receiver builds them.
///
/// `test/fixtures/provisioning_contract/provision-responses.json` is a copy of
/// observability-toolkit `services/api-provisioning-receiver/contract/provision-responses.json`,
/// which that repo regenerates from its real response builders and checks in CI. When the
/// receiver's answers change, copy the file here again; the contract tests then show what
/// the client reads differently.
library;

import 'dart:convert';
import 'dart:io';

const _goldenPath = 'test/fixtures/provisioning_contract/provision-responses.json';
const _successCaseName = 'success';

class ReceiverAnswer {
  const ReceiverAnswer(this.name, this.status, this.body);

  final String name;
  final int status;
  final Map<String, dynamic> body;
}

/// Every answer in the golden file, in its order.
final List<ReceiverAnswer> receiverAnswers = () {
  final golden = jsonDecode(File(_goldenPath).readAsStringSync()) as Map<String, dynamic>;
  return (golden['cases'] as List<dynamic>)
      .cast<Map<String, dynamic>>()
      .map(
        (c) => ReceiverAnswer(
          c['name'] as String,
          c['status'] as int,
          c['body'] as Map<String, dynamic>,
        ),
      )
      .toList();
}();

/// The receiver's success body: `{ ok, token, keyId, prefix, tier }`.
final ReceiverAnswer receiverSuccess = receiverAnswers.singleWhere(
  (a) => a.name == _successCaseName,
);

/// Every error answer.
final List<ReceiverAnswer> receiverErrors = receiverAnswers
    .where((a) => a.name != _successCaseName)
    .toList();
