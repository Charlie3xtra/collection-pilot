import json

# Let's inspect step 2 output which was saved to file:///home/user/.gemini/antigravity-cli/brain/464eb28a-dc29-4131-b3c7-6729dce80b68/.system_generated/steps/2/output.txt
with open('/home/user/.gemini/antigravity-cli/brain/464eb28a-dc29-4131-b3c7-6729dce80b68/.system_generated/steps/2/output.txt') as f:
    schema = json.load(f)
print("Schema top keys:", list(schema.keys()))
